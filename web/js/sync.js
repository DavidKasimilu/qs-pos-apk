import { IDB } from './idb.js';
import { supabase } from './auth.js';
import { CONFIG } from './config.js';
import { upsertCustomerRow } from './customer-db.js';

export const SyncEngine = {
  isSyncing: false,
  realtimeChannel: null,
  timer: null,
  onStatusChangeCallback: null,

  init(onStatusChange) {
    if (onStatusChange) {
      this.onStatusChangeCallback = onStatusChange;
      this.onStatusChangeCallback(navigator.onLine);
    }

    window.addEventListener('online', async () => {
      if (this.onStatusChangeCallback) this.onStatusChangeCallback(true);
      await this.pullDeltas();
      await this.syncPendingData();
    });

    window.addEventListener('offline', () => {
      if (this.onStatusChangeCallback) this.onStatusChangeCallback(false);
    });

    this.startBackgroundSync();
  },

  getActiveShopId() {
    try {
      // the store THIS device works on comes first: an employee can work in several stores
      const directShop = localStorage.getItem(CONFIG.STORAGE_KEYS.ACTIVE_SHOP);
      if (directShop) return directShop;
      const profile = JSON.parse(localStorage.getItem(CONFIG.STORAGE_KEYS.AUTH_PROFILE) || '{}');
      if (profile && profile.shop_id) return profile.shop_id;
    } catch {
      // Fall through
    }
    return null;
  },

  // Records a sale for the employee who made it (see process_pos_sale_as in pin-roles-and-offline-sales.sql).
  // Falls back to the plain function if the new one has not been installed yet.
  async processSale(order, items, payments) {
    const args = { p_order: order, p_items: items, p_payments: payments };
    if (!this.asFnMissing && order.cashier_id) {
      const res = await supabase.rpc('process_pos_sale_as', { p_cashier_id: order.cashier_id, ...args });
      const msg = res.error?.message || '';
      const missing = res.error && (res.error.code === 'PGRST202' || /could not find the function|schema cache/i.test(msg));
      if (!missing) return res;
      this.asFnMissing = true;
    }
    return supabase.rpc('process_pos_sale', args);
  },

  // Item remarks (e.g. "Extra hot"). They travel inside the sale; this call makes sure they are stored on the order
  // lines even when the server's sale function ignores unknown fields. Failures are harmless (the sale is already saved).
  async syncItemRemarks(items) {
    const rows = (items || []).filter((i) => i && i.id && i.remark).map((i) => ({ id: i.id, remark: i.remark }));
    if (!rows.length || this.remarkFnMissing || !supabase) return;
    try {
      const { error } = await supabase.rpc('qs_set_item_remarks', { p_items: rows });
      if (error && (error.code === 'PGRST202' || /could not find the function|schema cache/i.test(error.message || ''))) this.remarkFnMissing = true;
      else if (error) console.warn('[Sync] Item remarks not stored:', error.message);
    } catch (e) { console.warn('[Sync] Item remarks not stored:', e); }
  },

  startBackgroundSync() {
    const shopId = this.getActiveShopId();
    if (shopId) {
      this.setupRealtimeListeners(shopId);
    }

    if (navigator.onLine) {
      this.pullDeltas();
      this.syncPendingData();
    }

    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (navigator.onLine) {
        this.pullDeltas();
        this.syncPendingData();
      }
    }, CONFIG.SYNC?.POLL_INTERVAL_MS || 30000);
  },

  setupRealtimeListeners(shopId) {
    if (!supabase || !shopId) return;

    if (this.realtimeChannel) {
      supabase.removeChannel(this.realtimeChannel);
      this.realtimeChannel = null;
    }

    const channelName = `${CONFIG.SYNC?.CHANNEL_PREFIX || 'qs_shop'}_${shopId}_realtime`;

    this.realtimeChannel = supabase
      .channel(channelName)
      // Products / Catalog
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'products', filter: `shop_id=eq.${shopId}` },
        async (payload) => {
          if (payload.eventType === 'DELETE') {
            await IDB.removeProduct(payload.old.id);
          } else {
            await IDB.upsertProduct(payload.new);
          }
          window.dispatchEvent(new CustomEvent('catalog-updated', { detail: payload }));
        }
      )
      // Categories
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'categories', filter: `shop_id=eq.${shopId}` },
        async (payload) => {
          if (payload.eventType === 'DELETE') {
            await IDB.removeCategory(payload.old.id);
          } else {
            await IDB.upsertCategory(payload.new);
          }
          window.dispatchEvent(new CustomEvent('catalog-updated', { detail: payload }));
        }
      )
      // Inventory updates
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'inventory', filter: `shop_id=eq.${shopId}` },
        async (payload) => {
          await IDB.upsertInventory(payload.new);
          window.dispatchEvent(new CustomEvent('inventory-updated', { detail: payload.new }));
        }
      )
      // Customers
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'customers', filter: `shop_id=eq.${shopId}` },
        async (payload) => {
          if (payload.eventType === 'DELETE') {
            await IDB.removeCustomer(payload.old.id);
          } else {
            await IDB.upsertCustomer(payload.new);
          }
          window.dispatchEvent(new CustomEvent('customers-updated', { detail: payload }));
        }
      )
      .subscribe((status) => {
        window.dispatchEvent(new CustomEvent('sync-status-changed', { detail: { status } }));
      });
  },

  async pullDeltas() {
    if (!navigator.onLine || this.isSyncing) return;
    const shopId = this.getActiveShopId();
    if (!supabase || !shopId) return;

    try {
      const lastSync = localStorage.getItem(CONFIG.STORAGE_KEYS.LAST_SYNC_AT) || '1970-01-01T00:00:00.000Z';
      const syncStartTime = new Date().toISOString();

      // Delta: Products
      const { data: products } = await supabase
        .from('products')
        .select('*')
        .eq('shop_id', shopId)
        .gt('updated_at', lastSync);
      if (products && products.length) {
        await IDB.putBatch('cached_catalog', products);
      }

      // Delta: Categories
      const { data: categories } = await supabase
        .from('categories')
        .select('*')
        .eq('shop_id', shopId)
        .gt('updated_at', lastSync);
      if (categories && categories.length) {
        await IDB.putBatch('cached_categories', categories);
      }

      // Delta: Inventory
      const { data: inv } = await supabase
        .from('inventory')
        .select('*')
        .eq('shop_id', shopId)
        .gt('updated_at', lastSync);
      if (inv && inv.length) {
        await IDB.putBatch('cached_inventory', inv);
      }

      // Delta: Customers
      const { data: customers } = await supabase
        .from('customers')
        .select('*')
        .eq('shop_id', shopId)
        .gt('updated_at', lastSync);
      if (customers && customers.length) {
        await IDB.putBatch('cached_customers', customers);
      }

      localStorage.setItem(CONFIG.STORAGE_KEYS.LAST_SYNC_AT, syncStartTime);
      window.dispatchEvent(new CustomEvent('catalog-updated', { detail: { delta: true } }));
    } catch (err) {
      console.warn('[Sync] Delta pull exception:', err);
    }
  },

  async syncPendingData() {
    if (!navigator.onLine || this.isSyncing) return;
    this.isSyncing = true;
    window.dispatchEvent(new CustomEvent('sync-started'));

    try {
      // 1. Process Outbox Queue (Mutations made while offline), oldest first - this matters for shift
      // open/close: an open recorded offline must reach the server before the matching close does.
      const outbox = await IDB.getOutbox();
      outbox.sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
      this._shiftIdMap = new Map(); // local (offline) shift id -> real server id, resolved within this pass
      for (const item of outbox) {
        try {
          // Customers
          if (item.type === 'CREATE_CUSTOMER' || item.type === 'UPDATE_CUSTOMER') {
            const { error: err } = await upsertCustomerRow(supabase, item.payload);
            if (err) throw err;
          } else if (item.type === 'DELETE_CUSTOMER') {
            const { error: err } = await supabase.from('customers').delete().eq('id', item.payload.id);
            if (err) throw err;
          }
          // Products
          else if (item.type === 'CREATE_PRODUCT' || item.type === 'UPDATE_PRODUCT') {
            const { error: err } = await supabase.from('products').upsert([item.payload], { onConflict: 'id' });
            if (err) throw err;
          } else if (item.type === 'DELETE_PRODUCT') {
            const { error: err } = await supabase.from('products').delete().eq('id', item.payload.id);
            if (err) throw err;
          }
          // Categories
          else if (item.type === 'CREATE_CATEGORY' || item.type === 'UPDATE_CATEGORY') {
            const { error: err } = await supabase.from('categories').upsert([item.payload], { onConflict: 'id' });
            if (err) throw err;
          } else if (item.type === 'DELETE_CATEGORY') {
            const { error: err } = await supabase.from('categories').delete().eq('id', item.payload.id);
            if (err) throw err;
          }
          // Offline Sale Orders
          else if (item.type === 'SALE_ORDER') {
            const { error: saleErr } = await this.processSale(item.payload.order, item.payload.items, item.payload.payments);
            if (saleErr) throw saleErr;
          }
          // Shift opened while offline -> tell the server now that we are back online
          else if (item.type === 'OPEN_SHIFT') {
            const p = item.payload;
            const { data, error: shiftErr } = await supabase.rpc('open_shift', {
              p_shop_id: p.shop_id, p_opening_cash: p.opening_cash, p_notes: p.notes || null, p_device: p.device,
            });
            if (shiftErr) throw shiftErr;
            if (data?.shift?.id) {
              this._shiftIdMap.set(p.localId, data.shift.id);
              await IDB.remapShiftId(p.localId, data.shift.id);
            }
            window.dispatchEvent(new CustomEvent('qs:shift-open-synced', { detail: { localId: p.localId, shift: data?.shift || null } }));
          }
          // Shift closed while offline -> same idea; resolve a same-pass local id if the open was offline too
          else if (item.type === 'CLOSE_SHIFT') {
            const p = item.payload;
            const resolvedId = this._shiftIdMap.get(p.shift_id) || p.shift_id;
            const { data, error: shiftErr } = await supabase.rpc('close_shift', {
              p_shift_id: resolvedId, p_actual_cash: p.actual_cash, p_notes: p.notes || null,
            });
            if (shiftErr) throw shiftErr;
            window.dispatchEvent(new CustomEvent('qs:shift-close-synced', { detail: { localId: p.shift_id, shift: data?.shift || null } }));
          }

          // Successfully synchronized online -> remove from outbox
          await IDB.removeOutboxItem(item.id);
        } catch (err) {
          console.warn(`[Sync] Outbox item ${item.id} (${item.type}) error:`, err);
          break; // Stop outbox processing to maintain transaction order
        }
      }

      // 2. Process Pending Offline Orders
      const pending = await IDB.getPendingOrders();
      for (const order of pending) {
        const orderPayload = {
          id: order.id,
          shop_id: order.shop_id,
          cashier_id: order.cashier_id,
          customer_id: order.customer_id,
          shift_id: order.shift_id || null,
          receipt_no: order.receipt_no,
          subtotal: order.subtotal,
          discount_amount: order.discount_amount || 0,
          tax_amount: order.tax_amount || 0,
          total: order.total,
          order_status: order.order_status || 'completed',
          service_type: order.service_type || 'walk_in',
          synced_from_offline: true,
          offline_created_at: order.offline_created_at || order.created_at,
          created_at: order.created_at || new Date().toISOString()
        };

        const itemsPayload = (order.items || []).map((item) => ({
          id: item.id || crypto.randomUUID(),
          order_id: order.id,
          product_id: item.product_id,
          product_name: item.product_name,
          unit_price: item.unit_price,
          cost_price: item.cost_price || 0,
          quantity: item.quantity,
          tax_rate: item.tax_rate || 0,
          discount_amount: item.discount_amount || 0,
          total: item.total,
          remark: item.remark || null
        }));

        const paymentsPayload = (order.payments || []).map((pay) => ({
          id: pay.id || crypto.randomUUID(),
          order_id: order.id,
          amount: pay.amount,
          payment_method: pay.payment_method || 'cash',
          reference_no: pay.reference_no || null,
          reference_code: pay.reference_code || pay.reference_no || null,
          created_at: pay.created_at || order.created_at || new Date().toISOString()
        }));

        let pushSuccess = false;
        let rpcRejected = false;
        try {
          const { error: rpcErr } = await this.processSale(orderPayload, itemsPayload, paymentsPayload);

          if (!rpcErr) {
            pushSuccess = true;
            this.syncItemRemarks(itemsPayload);
          } else if (/^(P0001|42501|22|23)/.test(String(rpcErr.code || ''))) {
            // The server REFUSED this sale (not allowed, bad data, wrong store...). Do not bypass its checks with
            // direct inserts (that would skip stock deduction). Keep it pending and surface it.
            console.warn('[Sync] Sale rejected by the server, kept pending:', rpcErr.message);
            rpcRejected = true;
          } else {
            console.warn('[Sync] RPC unavailable, falling back to direct table inserts:', rpcErr.message);
          }
        } catch (rpcEx) {
          console.warn('[Sync] RPC exception, falling back to direct tables:', rpcEx);
        }

        if (!pushSuccess && rpcRejected) continue;

        if (!pushSuccess) {
          const { error: orderErr } = await supabase.from('orders').upsert([orderPayload]);
          if (orderErr) {
            console.warn('[Sync] Order push error:', orderErr.message);
            continue;
          }

          if (itemsPayload.length) {
            await supabase.from('order_items').upsert(itemsPayload);
          }

          if (paymentsPayload.length) {
            await supabase.from('payments').upsert(paymentsPayload);
          }
        }

        await IDB.removeOfflineOrder(order.id);
        await IDB.saveReceipt(order);
      }

      // 3. Process Pending Offline Refunds (no server RPC for these yet: direct table inserts only,
      //    never routed through process_pos_sale which is written for sales, not returns).
      const pendingRefunds = await IDB.getPendingRefunds();
      for (const refund of pendingRefunds) {
        const orderPayload = {
          id: refund.id,
          shop_id: refund.shop_id,
          cashier_id: refund.cashier_id,
          customer_id: refund.customer_id,
          shift_id: refund.shift_id || null,
          receipt_no: refund.receipt_no,
          subtotal: refund.subtotal,
          discount_amount: refund.discount_amount || 0,
          tax_amount: refund.tax_amount || 0,
          total: refund.total,
          order_status: refund.order_status || 'refunded',
          service_type: refund.service_type || 'walk_in',
          synced_from_offline: true,
          offline_created_at: refund.offline_created_at || refund.created_at,
          created_at: refund.created_at || new Date().toISOString()
        };

        try {
          const { error: orderErr } = await supabase.from('orders').upsert([orderPayload]);
          if (orderErr) {
            console.warn('[Sync] Refund push error:', orderErr.message);
            continue;
          }
          const itemsPayload = (refund.items || []).map((item) => ({
            id: item.id || crypto.randomUUID(),
            order_id: refund.id,
            product_id: item.product_id,
            product_name: item.product_name,
            unit_price: item.unit_price,
            cost_price: item.cost_price || 0,
            quantity: item.quantity,
            tax_rate: item.tax_rate || 0,
            discount_amount: item.discount_amount || 0,
            total: item.total
          }));
          if (itemsPayload.length) await supabase.from('order_items').upsert(itemsPayload);

          const paymentsPayload = (refund.payments || []).map((pay) => ({
            id: pay.id || crypto.randomUUID(),
            order_id: refund.id,
            amount: pay.amount,
            payment_method: pay.payment_method || 'cash',
            reference_no: pay.reference_no || null,
            reference_code: pay.reference_code || pay.reference_no || null,
            created_at: pay.created_at || refund.created_at || new Date().toISOString()
          }));
          if (paymentsPayload.length) await supabase.from('payments').upsert(paymentsPayload);
        } catch (err) {
          console.warn('[Sync] Refund push exception:', err);
          continue;
        }

        await IDB.removeOfflineRefund(refund.id);
        await IDB.saveReceipt(refund);
      }

      window.dispatchEvent(new CustomEvent('sync-completed', { detail: { success: true } }));
    } catch (e) {
      console.warn('[Sync] Background sync exception:', e);
      window.dispatchEvent(new CustomEvent('sync-completed', { detail: { success: false, error: e } }));
    } finally {
      this.isSyncing = false;
      // Keep the on-device "last 10 shifts" list fresh for offline viewing. This runs LAST and is never
      // awaited here on purpose: it is read-only bookkeeping and must not delay or block the sync above.
      this._refreshShiftHistoryCache();
    }
  },

  // Best-effort, non-blocking: mirrors the shop's most recent shifts into IDB so Shift history still shows
  // something useful when the device is offline. Failures here are silent and never affect the sync above.
  async _refreshShiftHistoryCache() {
    if (!navigator.onLine || !supabase) return;
    const shopId = this.getActiveShopId();
    if (!shopId) return;
    try {
      const { data, error } = await supabase.from('shifts').select('*').eq('shop_id', shopId)
        .order('opened_at', { ascending: false }).limit(10);
      if (!error && data) await IDB.setShiftHistory(data);
    } catch (e) { /* offline-viewing cache only: never surfaced, never retried eagerly */ }
  },

  destroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.realtimeChannel && supabase) {
      supabase.removeChannel(this.realtimeChannel);
      this.realtimeChannel = null;
    }
  }
};

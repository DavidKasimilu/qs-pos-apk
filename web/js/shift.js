// Shift management for the mobile POS.
// One shift per SHOP (shared by every staff member and device). The database decides whether a sale
// may be saved; this module makes the rules visible: start-shift prompt, shift screen, closing, polling.
import { supabase, Auth } from './auth.js';
import { SyncEngine } from './sync.js';
import { IDB } from './idb.js';
import { UI } from './ui.js';

const CACHE_KEY = 'qs_pos_shift_cache';
const POLL_MS = 45000;
const MANAGER_ROLES = ['admin', 'owner', 'manager'];

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '-');
const currency = () => Auth.currentShop?.currency || 'KES';
const isBusinessError = (err) => /^(P0001|42501|22|23)/.test(String(err?.code || ''));
const isMissingFunction = (err) =>
  /PGRST202|42883/.test(String(err?.code || '')) || /could not find the function|does not exist/i.test(String(err?.message || ''));

// ---------------------------------------------------------------------------
// A tiny reusable popup (also used for the "admin: use your password" message)
// ---------------------------------------------------------------------------
export function showNotice({ title, message, actions }) {
  document.getElementById('qs-notice')?.remove();
  const buttons = (actions && actions.length ? actions : [{ label: 'OK', primary: true }]);
  const wrap = document.createElement('div');
  wrap.id = 'qs-notice';
  wrap.className = 'qs-dialog-backdrop';
  wrap.innerHTML = `
    <div class="qs-dialog" role="alertdialog" aria-modal="true">
      <h3 class="qs-dialog-title">${esc(title)}</h3>
      <p class="qs-dialog-msg">${esc(message)}</p>
      <div class="qs-dialog-actions"></div>
    </div>`;
  const row = wrap.querySelector('.qs-dialog-actions');
  buttons.forEach((b) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = b.label;
    btn.className = `qs-dialog-btn${b.primary ? ' primary' : ''}`;
    btn.onclick = () => { wrap.remove(); if (b.onClick) b.onClick(); };
    row.appendChild(btn);
  });
  document.body.appendChild(wrap);
}

export const Shift = {
  state: { loaded: false, required: false, shift: null, unavailable: false },
  active: false,
  mounted: false,
  timer: null,
  closingLocally: false,

  // ------------------------------------------------------------------ rules
  allowsSales() {
    if (!this.state.loaded) return false;                 // unknown: do not sell
    if (this.state.unavailable) return true;              // server has no shift feature yet: do not brick the POS
    return !this.state.required || !!this.state.shift;
  },

  // Who may start a shift: admins/owners, roles holding the 'pos.shift' right (or '*'), and - for roles that
  // have no POS rights saved yet - everybody except plain staff (the previous behaviour).
  canStart() {
    const tier = String(Auth.currentProfile?.role || '').toLowerCase();
    if (['admin', 'owner'].includes(tier)) return true;
    const rights = Auth.currentProfile?.access_role?.rights;
    if (Array.isArray(rights) && (rights.includes('*') || rights.some((k) => String(k).startsWith('pos.')))) {
      return rights.includes('*') || rights.includes('pos.shift');
    }
    return tier !== 'staff';
  },

  canCloseCurrent() {
    const s = this.state.shift;
    if (!s) return false;
    const role = String(Auth.currentProfile?.role || '').toLowerCase();
    return MANAGER_ROLES.includes(role) || s.opened_by === Auth.currentUser?.id;
  },

  // ------------------------------------------------------------------ lifecycle
  async start() {
    this.active = true;
    this.mount();
    await this.refresh();
    clearInterval(this.timer);
    this.timer = setInterval(() => { if (navigator.onLine && document.visibilityState !== 'hidden') this.refresh(); }, POLL_MS);
  },

  stop() {
    this.active = false;
    clearInterval(this.timer);
    window.__qsSalesBlocked = false;
    document.body.classList.remove('shift-locked');
    document.getElementById('qs-shift-empty')?.style.setProperty('display', 'none');
    document.getElementById('pos-items-container')?.classList.remove('shift-hidden');
  },

  readCache(shopId) {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      return c && c.shopId === shopId ? c : null;
    } catch (e) { return null; }
  },

  apply(next) {
    const prevShiftId = this.state.shift?.id || null;
    this.state = next;
    window.__qsSalesBlocked = !this.allowsSales();

    const shopId = Auth.currentShop?.id;
    if (shopId && next.loaded && !next.unavailable) {
      try { localStorage.setItem(CACHE_KEY, JSON.stringify({ shopId, required: next.required, shift: next.shift, at: Date.now() })); } catch (e) { /* ignore */ }
    }

    // someone closed the shift on another device
    if (prevShiftId && !next.shift && next.required && !this.closingLocally && this.active) {
      showNotice({ title: 'Shift closed', message: 'The shift for this store was closed. Start a new shift to continue selling.' });
    }
    this.render();
  },

  async refresh() {
    const shopId = Auth.currentShop?.id;
    if (!shopId) return;

    if (navigator.onLine) {
      try {
        const { data, error } = await supabase.rpc('get_shift_state', { p_shop_id: shopId });
        if (error) throw error;
        this.apply({ loaded: true, required: !!data.required, shift: data.shift || null, unavailable: false });
        return;
      } catch (err) {
        if (isMissingFunction(err)) {
          this.apply({ loaded: true, required: false, shift: null, unavailable: true });
          return;
        }
        console.warn('[Shift] could not reach the server, using the last known state:', err.message);
      }
    }

    const cached = this.readCache(shopId);
    if (cached) this.apply({ loaded: true, required: !!cached.required, shift: cached.shift || null, unavailable: false });
    else this.apply({ loaded: false, required: true, shift: null, unavailable: false });
  },

  // ------------------------------------------------------------------ actions
  async startShift(openingCash, notes) {
    const shopId = Auth.currentShop?.id;
    const { data, error } = await supabase.rpc('open_shift', {
      p_shop_id: shopId,
      p_opening_cash: openingCash,
      p_notes: notes || null,
      p_device: String(navigator.userAgent || '').slice(0, 120),
    });
    if (error) throw new Error(error.message);
    this.apply({ loaded: true, required: true, shift: data.shift, unavailable: false });
    return data;
  },

  async closeShift(countedCash, notes) {
    const s = this.state.shift;
    if (!s) throw new Error('There is no open shift.');

    // push every pending sale first so the shift totals are complete
    try { await SyncEngine.syncPendingData(); } catch (e) { /* offline: handled below */ }
    const pending = await IDB.getPendingOrders();
    if (pending.length && !await UI.confirm(`${pending.length} sale(s) on this device have not synced yet.\nThey will still be counted once they sync. Close the shift anyway?`)) {
      return null;
    }

    this.closingLocally = true;
    try {
      const { data, error } = await supabase.rpc('close_shift', {
        p_shift_id: s.id, p_actual_cash: countedCash, p_notes: notes || null,
      });
      if (error) throw new Error(error.message);
      await this.refresh();
      return data.shift;
    } finally {
      this.closingLocally = false;
    }
  },

  // ------------------------------------------------------------------ UI
  // Start flow: "Open Shift" (amount) -> "Start Shift" (are you sure?) -> shift opens.
  async beginStart() {
    if (!this.canStart()) return;
    if (!navigator.onLine) return UI.alert('You are offline. Connect to the internet to start a shift.');
    const raw = await UI.prompt('Enter shift opening amount', {
      title: 'Open Shift', value: '0.00', okLabel: 'Open shift',
      validate: (v) => { const n = parseFloat(v === '' ? '0' : v); return Number.isNaN(n) || n < 0 ? 'Enter 0 or more.' : ''; },
    });
    if (raw === null) return;
    const cash = parseFloat(raw === '' ? '0' : raw);
    const ok = await UI.confirm(`Are you sure want to start shift ?\n\nStarting cash amount : ${money(cash)}`, {
      title: 'Start Shift', okLabel: 'Start',
    });
    if (!ok) return;
    try {
      const res = await this.startShift(cash, null);
      if (!res.created) showNotice({ title: 'Shift already running', message: 'A shift was already started for this store. You have joined it.' });
    } catch (err) {
      UI.alert(err.message);
    }
  },

  mount() {
    if (this.mounted) return;
    this.mounted = true;

    // 1) empty state shown in place of the products while no shift is open
    const empty = document.createElement('div');
    empty.id = 'qs-shift-empty';
    empty.className = 'shift-empty';
    empty.style.display = 'none';
    empty.innerHTML = `
      <svg viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9.5"/><path d="M12 6.5V12l3.5 3.5"/></svg>
      <p class="shift-empty-title"></p>
      <p class="shift-empty-sub"></p>
      <button type="button" class="btn-primary-blue shift-empty-btn">START SHIFT</button>`;
    empty.querySelector('.shift-empty-btn').onclick = () => this.beginStart();

    // 2) shift status strip above the charge bar (only while a shift is open)
    const strip = document.createElement('div');
    strip.id = 'qs-shift-strip';
    strip.style.cssText = 'display:none; font-size:0.75rem; font-weight:700; text-align:center; padding:5px 8px; cursor:pointer;';
    strip.onclick = () => this.openModal();
    const pill = document.getElementById('connection-status-pill');
    if (pill && pill.parentNode) pill.parentNode.insertBefore(strip, pill);
    else document.body.appendChild(strip);
    this.emptyEl = empty;

    // 3) menu entry: 3-dot menu (shift end lives in Cash management)
    const overflow = document.getElementById('overflow-popup');
    const lockItem = document.getElementById('opt-lock-terminal');
    if (overflow && lockItem && !document.getElementById('opt-shift')) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'overflow-menu-item';
      item.id = 'opt-shift';
      item.innerHTML = '<i data-lucide="clock" style="width:16px; height:16px;"></i><span>Shift</span>';
      item.onclick = (e) => { e.preventDefault(); overflow.classList.add('hidden'); this.openModal(); };
      overflow.insertBefore(item, lockItem);
      if (window.lucide) window.lucide.createIcons({ root: overflow });
    }

    window.addEventListener('qs:need-shift', () => this.render());
    window.addEventListener('online', () => this.active && this.refresh());
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && this.active) this.refresh(); });
  },

  render() {
    if (!this.mounted) return;
    const strip = document.getElementById('qs-shift-strip');
    const list = document.getElementById('pos-items-container');
    const empty = this.emptyEl;
    const need = this.active && this.state.loaded && !this.state.unavailable && this.state.required && !this.state.shift;
    const unknown = this.active && !this.state.loaded;
    const locked = need || unknown;

    document.body.classList.toggle('shift-locked', locked);
    if (list) {
      list.classList.toggle('shift-hidden', locked);
      // keep the empty state right before the product list (the list moves on tablets)
      if (empty && list.parentNode && empty.nextSibling !== list) list.parentNode.insertBefore(empty, list);
    }
    if (empty) {
      empty.style.display = locked ? 'flex' : 'none';
      const title = empty.querySelector('.shift-empty-title');
      const sub = empty.querySelector('.shift-empty-sub');
      const btn = empty.querySelector('.shift-empty-btn');
      btn.style.display = 'none';
      sub.textContent = '';
      if (unknown) {
        title.textContent = 'Open shift to continue';
        sub.textContent = 'Connect to the internet to check the shift for this store.';
      } else if (this.canStart()) {
        title.textContent = 'Open shift to continue';
        btn.style.display = '';
        btn.disabled = !navigator.onLine;
        if (!navigator.onLine) sub.textContent = 'You are offline. Connect to the internet to start a shift.';
      } else {
        title.textContent = 'No shift is open';
        sub.textContent = 'You do not have permission to start a shift. Ask a manager or administrator to start one.';
      }
    }

    if (strip) {
      if (this.active && this.state.loaded && !this.state.unavailable && this.state.required && this.state.shift) {
        strip.style.display = 'block';
        strip.style.background = '#dcfce7'; strip.style.color = '#166534';
        strip.textContent = `Shift open since ${new Date(this.state.shift.opened_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} - ${this.state.shift.opened_by_name || ''}`;
      } else {
        strip.style.display = 'none';
      }
    }
  },

  async openModal() {
    if (!this.canStart()) {
      showNotice({ title: 'Not available', message: 'You do not have permission to open the shift screen.' });
      return;
    }
    await this.refresh();
    if (!this.state.shift) { UI.toast('No shift is open'); return; }

    const s = this.state.shift;
    const t = s.totals || {};
    const cur = esc(currency());
    const row = (label, value, strong) => `
      <div style="display:flex; justify-content:space-between; padding:7px 0; border-bottom:1px solid #f1f5f9; font-size:0.9rem;">
        <span style="color:#64748b;">${label}</span><span style="${strong ? 'font-weight:800; color:#0f172a;' : 'font-weight:600; color:#334155;'}">${value}</span>
      </div>`;

    document.getElementById('qs-shift-modal')?.remove();
    const wrap = document.createElement('div');
    wrap.id = 'qs-shift-modal';
    wrap.style.cssText = 'position:fixed; inset:0; z-index:9700; background:rgba(15,23,42,.55); display:flex; align-items:flex-end; justify-content:center;';
    wrap.innerHTML = `
      <div style="background:#fff; width:100%; max-width:520px; max-height:92vh; overflow-y:auto; border-radius:18px 18px 0 0; padding:20px 20px 28px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
          <h3 style="margin:0; font-size:1.15rem;">Current shift <span style="font-size:0.7rem; background:#dcfce7; color:#166534; padding:3px 8px; border-radius:99px; margin-left:6px; vertical-align:middle;">OPEN</span></h3>
          <button type="button" id="qs-shift-x" class="qs-dialog-btn primary">Close</button>
        </div>
        ${row('Started', esc(when(s.opened_at)))}
        ${row('Started by', esc(s.opened_by_name || '-'))}
        ${row('Opening cash', `${money(s.opening_cash)} ${cur}`)}
        <div style="height:10px;"></div>
        ${row('Sales (orders)', esc(t.orders_count ?? 0))}
        ${row('Total sales', `${money(t.total_sales)} ${cur}`, true)}
        ${row('Cash payments', `${money(t.cash_sales)} ${cur}`)}
        ${row('Other payments', `${money(t.other_payments)} ${cur}`)}
        ${row('On credit (unpaid)', `${money(t.credit_sales)} ${cur}`)}
        ${row('Cash in / out', `${money(t.cash_in)} / ${money(t.cash_out)}`)}
        ${row('Expected cash in drawer', `${money(t.expected_cash)} ${cur}`, true)}
        <div id="qs-shift-actions" style="margin-top:18px;"></div>
      </div>`;
    document.body.appendChild(wrap);
    wrap.querySelector('#qs-shift-x').onclick = () => wrap.remove();
    wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };

    const actions = wrap.querySelector('#qs-shift-actions');
    if (!this.canCloseCurrent()) {
      actions.innerHTML = '<p style="font-size:0.8rem; color:#64748b; margin:0;">Only the person who started this shift, or a manager, can close it.</p>';
      return;
    }
    actions.innerHTML = `<button type="button" id="qs-shift-close-btn" class="btn-primary-blue btn-danger">CLOSE SHIFT / END OF DAY</button>`;
    actions.querySelector('#qs-shift-close-btn').onclick = () => {
      actions.innerHTML = `
        <label style="display:block; font-size:0.75rem; font-weight:700; color:#475569; margin-bottom:6px;">Cash counted in the drawer (${cur})</label>
        <input id="qs-close-cash" type="number" inputmode="decimal" min="0" step="0.01" placeholder="${money(t.expected_cash)}" style="width:100%; box-sizing:border-box; padding:12px; font-size:1.1rem; border:1.5px solid #cbd5e1; border-radius:10px; margin-bottom:12px;" />
        <input id="qs-close-notes" type="text" maxlength="200" placeholder="Note (optional)" style="width:100%; box-sizing:border-box; padding:12px; border:1.5px solid #cbd5e1; border-radius:10px; margin-bottom:14px;" />
        <button type="button" id="qs-close-confirm" class="btn-primary-blue btn-danger">CONFIRM CLOSE</button>`;
      actions.querySelector('#qs-close-confirm').onclick = async () => {
        const counted = parseFloat(actions.querySelector('#qs-close-cash').value);
        if (Number.isNaN(counted) || counted < 0) return UI.alert('Enter the cash counted in the drawer.');
        const btn = actions.querySelector('#qs-close-confirm');
        btn.disabled = true; btn.textContent = 'CLOSING...';
        try {
          const closed = await this.closeShift(counted, actions.querySelector('#qs-close-notes').value.trim());
          if (!closed) { btn.disabled = false; btn.textContent = 'CONFIRM CLOSE'; return; }
          wrap.remove();
          const diff = Number(closed.cash_variance) || 0;
          showNotice({
            title: 'Shift closed',
            message: `Total sales: ${money(closed.totals?.total_sales)} ${currency()}\nExpected cash: ${money(closed.expected_cash)}\nCounted cash: ${money(closed.actual_cash)}\nDifference: ${diff > 0 ? '+' : ''}${money(diff)} ${currency()}`,
          });
        } catch (err) {
          UI.alert(err.message);
          btn.disabled = false; btn.textContent = 'CONFIRM CLOSE';
        }
      };
    };
  },
};

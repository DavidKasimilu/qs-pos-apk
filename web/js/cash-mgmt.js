// Cash management screen (Manage sales > Cash management): shift summary, Shift end, Drawer transaction,
// shift history and a printable shift report.
import { supabase, Auth } from './auth.js';
import { Shift, showNotice } from './shift.js';
import { UI } from './ui.js';
import { Currency } from './currency.js';
import { printHtmlDoc } from './receipt.js';
import { Prefs } from './prefs.js';
import { IDB } from './idb.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const METHODS = { cash: 'Cash', mpesa: 'Mobile Money', card: 'Card' };
const methodLabel = (m) => METHODS[m] || (String(m || 'other').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()));
const $ = (id) => document.getElementById(id);

const fmtDate = (d) => d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' }).replace(', ', ',');
const fmtDateTime = (iso) => {
  if (!iso) return '-';
  const d = new Date(iso);
  return `${fmtDate(d)} ${d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}`;
};

let report = null;   // the numbers currently on screen (also used by Shift end and Print)

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------
async function shiftNumber(s) {
  const direct = s.shift_number ?? s.number;
  if (direct != null) return direct;
  try {
    const { count, error } = await supabase.from('shifts').select('id', { count: 'exact', head: true })
      .eq('shop_id', Auth.currentShop.id).lte('opened_at', s.opened_at);
    if (!error && count != null) return count;
  } catch (e) { /* fall through */ }
  return '-';
}

async function loadOrders(s) {
  const { data: orders, error } = await supabase.from('orders')
    .select('id,total,discount_amount,order_status').eq('shift_id', s.id);
  if (error) throw error;
  const live = (orders || []).filter((o) => !/cancel|void/i.test(String(o.order_status || '')));
  const ids = live.map((o) => o.id);
  const pays = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error: e2 } = await supabase.from('payments')
      .select('order_id,payment_method,amount').in('order_id', ids.slice(i, i + 100));
    if (e2) throw e2;
    pays.push(...(data || []));
  }
  return { live, pays };
}

async function compute(s = Shift.state.shift) {
  if (!s) return null;
  const t = s.totals || {};
  const rep = {
    shift: s, number: await shiftNumber(s),
    start: Number(s.opening_cash) || 0,
    cashSale: Number(t.cash_sales) || 0, cashRefund: 0,
    advance: 0, creditSettle: 0,
    paidIn: Number(t.cash_in) || 0, paidOut: Number(t.cash_out) || 0,
    gross: Number(t.total_sales) || 0, refunds: 0, discounts: 0, creditNote: 0,
    tendered: (Number(t.cash_sales) || 0) + (Number(t.other_payments) || 0),
    bySale: { cash: Number(t.cash_sales) || 0 }, byRefund: {},
    partial: false,
  };
  if (Number(t.other_payments)) rep.bySale.other = Number(t.other_payments);

  if (navigator.onLine && supabase) {
    try {
      const { live, pays } = await loadOrders(s);
      const refundIds = new Set(live.filter((o) => /refund|return/i.test(String(o.order_status || ''))).map((o) => o.id));
      rep.discounts = live.reduce((a, o) => a + (Number(o.discount_amount) || 0), 0);
      rep.gross = live.reduce((a, o) => a + (Number(o.total) || 0), 0) + rep.discounts;
      rep.refunds = live.filter((o) => refundIds.has(o.id)).reduce((a, o) => a + (Number(o.total) || 0), 0);
      rep.bySale = {}; rep.byRefund = {};
      let tender = 0;
      pays.forEach((p) => {
        const m = p.payment_method || 'cash', a = Number(p.amount) || 0;
        rep.bySale[m] = (rep.bySale[m] || 0) + a;
        tender += a;
        if (refundIds.has(p.order_id)) rep.byRefund[m] = (rep.byRefund[m] || 0) + a;
      });
      rep.cashSale = rep.bySale.cash || 0;
      rep.cashRefund = rep.byRefund.cash || 0;
      rep.tendered = tender - rep.refunds;
    } catch (err) {
      console.warn('[CashMgmt] using the shift totals only:', err.message || err);
      rep.partial = true;
    }
  } else rep.partial = true;

  if (s.closed_at && s.actual_cash != null) rep.actual = Number(s.actual_cash);
  rep.net = rep.gross - rep.refunds - rep.discounts - rep.creditNote;
  rep.expected = r2(rep.start + rep.cashSale + rep.advance + rep.creditSettle - rep.cashRefund + rep.paidIn - rep.paidOut);
  return rep;
}

// ---------------------------------------------------------------------------
// Main screen
// ---------------------------------------------------------------------------
const row = (label, value, cls = '') => `<div class="cm-row ${cls}"><span>${esc(label)}</span><span>${esc(value)}</span></div>`;

function render(rep, target = 'cm-body') {
  const body = $(target);
  if (!body) return;
  if (!rep) {
    body.innerHTML = '<div class="cm-card"><p class="cm-empty">No shift is open. Start a shift to see the cash drawer.</p></div>';
    return;
  }
  const s = rep.shift;
  const list = (obj, empty) => {
    const keys = Object.keys(obj).filter((k) => obj[k]);
    return keys.length ? keys.map((k) => `<div class="cm-pay"><span>${esc(methodLabel(k))}</span><span>${money(obj[k])}</span></div>`).join('') : `<p class="cm-empty">${empty}</p>`;
  };
  body.innerHTML = `
    <div class="cm-meta">Shift number: ${esc(rep.number)}</div>
    <div class="cm-meta cm-meta2"><span>Shift opened by: ${esc(s.opened_by_name || '-')}</span><span>${esc(fmtDateTime(s.opened_at))}</span></div>
    ${s.closed_at ? `<div class="cm-meta cm-meta2 cm-meta3"><span>Shift closed by: ${esc(s.closed_by_name || s.closed_by_user || '-')}</span><span>${esc(fmtDateTime(s.closed_at))}</span></div>` : ''}
    <div class="cm-card">
      <h4>Cash drawer</h4>
      ${row('Starting cash', money(rep.start))}
      ${row('Cash sale', money(rep.cashSale))}
      ${row('Advance payment', money(rep.advance))}
      ${row('Cash credit settlements', money(rep.creditSettle))}
      ${row('Cash refund', money(rep.cashRefund))}
      ${row('Paid in', money(rep.paidIn))}
      ${row('Paid out', money(rep.paidOut))}
      ${row('Expected cash amount', money(rep.expected), 'cm-strong')}
    </div>
    <div class="cm-card">
      <h4>Sales summary</h4>
      ${row('Gross sales', money(rep.gross), 'cm-strong')}
      ${row('Refunds', money(rep.refunds))}
      ${row('Discounts', money(rep.discounts))}
      ${row('Credit note', money(rep.creditNote))}
      ${row('Net sales', money(rep.net), 'cm-strong')}
      ${row('Total tendered', money(rep.tendered), 'cm-strong')}
    </div>
    <div class="cm-card"><h4>Payment type wise sale</h4>${list(rep.bySale, 'No sales yet.')}</div>
    <div class="cm-card"><h4>Payment types wise refunds</h4>${list(rep.byRefund, 'No refunds.')}</div>
    ${rep.partial ? '<p class="cm-note">Offline: showing the last known shift totals. Connect to the internet for the full breakdown.</p>' : ''}`;
}

async function refresh() {
  if (!$('cm-body')) return;
  Currency.applyLabels();
  await Shift.refresh();
  report = await compute();
  render(report);
  await loadEntries();
}

async function loadEntries() {
  const list = $('cash-entries-list');
  const s = Shift.state.shift;
  if (!list) return;
  if (!s) { list.innerHTML = ''; return; }
  if (!navigator.onLine || !supabase) {
    list.innerHTML = '<p class="cm-empty">Connect to the internet to see cash entries.</p>';
    return;
  }
  const { data, error } = await supabase.from('cash_transactions').select('*')
    .eq('shop_id', Auth.currentShop.id).gte('created_at', s.opened_at).order('created_at', { ascending: false });
  if (error) { list.innerHTML = `<p class="cm-empty" style="color:#b91c1c;">${esc(error.message)}</p>`; return; }
  list.innerHTML = data.length ? data.map((c) => `
    <div class="cm-entry">
      <div><div style="font-weight:600;">${c.action_type === 'in' ? 'Paid in' : 'Paid out'}${c.note ? ' - ' + esc(c.note) : ''}</div>
      <div class="cm-time">${new Date(c.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div></div>
      <strong style="color:${c.action_type === 'in' ? '#166534' : '#b91c1c'};">${c.action_type === 'in' ? '+' : '-'} ${money(c.amount)}</strong>
    </div>`).join('') : '<p class="cm-empty">No cash in/out recorded this shift.</p>';
}

// ---------------------------------------------------------------------------
// Cash drawer report: a running Time / Reason / Amount / Balance ledger for the open shift
// ---------------------------------------------------------------------------
let drawerReportRows = [];

async function buildDrawerReportRows() {
  const s = Shift.state.shift;
  if (!s) return [];
  const start = Number(s.opening_cash) || 0;
  const rows = [{ time: s.opened_at, reason: 'Open Balance', amount: start, balance: start }];
  if (navigator.onLine && supabase) {
    const { data, error } = await supabase.from('cash_transactions').select('*')
      .eq('shop_id', Auth.currentShop.id).gte('created_at', s.opened_at).order('created_at', { ascending: true });
    if (!error && data) {
      let bal = start;
      data.forEach((c) => {
        const amt = (c.action_type === 'in' ? 1 : -1) * (Number(c.amount) || 0);
        bal = r2(bal + amt);
        rows.push({ time: c.created_at, reason: c.action_type === 'in' ? (c.note ? `Paid in - ${c.note}` : 'Paid in') : (c.note ? `Paid out - ${c.note}` : 'Paid out'), amount: amt, balance: bal });
      });
    }
  }
  return rows;
}

function renderDrawerReport(rows) {
  const body = $('cdr-body');
  if (!body) return;
  body.innerHTML = rows.length ? rows.map((r) => `
    <tr>
      <td>${esc(fmtTime(new Date(r.time)))}</td>
      <td>${esc(r.reason)}</td>
      <td class="${r.amount > 0 ? 'cdr-pos' : r.amount < 0 ? 'cdr-neg' : ''}">${r.amount > 0 ? '+' : ''}${money(r.amount)}</td>
      <td>${money(r.balance)}</td>
    </tr>`).join('') : '<tr><td colspan="4" style="text-align:center; color:var(--text-muted);">No activity recorded for this shift.</td></tr>';
}

async function openDrawerReport() {
  if (!Shift.state.shift) return UI.alert('There is no open shift.');
  openSub('screen-cash-drawer-report');
  renderDrawerReport([]);
  drawerReportRows = await buildDrawerReportRows();
  renderDrawerReport(drawerReportRows);
}

function printDrawerReport() {
  if (!drawerReportRows.length) return UI.alert('Nothing to print.');
  const rows = drawerReportRows.map((r) => `<tr><td>${esc(fmtTime(new Date(r.time)))}</td><td>${esc(r.reason)}</td><td style="text-align:right;">${r.amount > 0 ? '+' : ''}${money(r.amount)}</td><td style="text-align:right;">${money(r.balance)}</td></tr>`).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Cash drawer report</title>
  <style>body{font-family:monospace;font-size:12px;color:#000;}h3{text-align:center;}table{width:100%;border-collapse:collapse;}td,th{padding:3px 4px;border-bottom:1px solid #ccc;}</style></head>
  <body><h3>Cash drawer report</h3><table><thead><tr><th>Time</th><th>Reason</th><th style="text-align:right;">Amount</th><th style="text-align:right;">Balance</th></tr></thead><tbody>${rows}</tbody></table></body></html>`;
  printHtmlDoc(html);
}

// ---------------------------------------------------------------------------
// Sub screens
// ---------------------------------------------------------------------------
const SUBS = ['screen-shift-end', 'screen-drawer-txn', 'screen-cash-drawer-report', 'screen-shift-history', 'screen-shift-detail'];
let detailRep = null;
let historyRows = [];
function openSub(id) { SUBS.forEach((s) => $(s)?.classList.toggle('hidden', s !== id)); }
function closeSubs() { SUBS.forEach((s) => $(s)?.classList.add('hidden')); }

function updateDiff() {
  const exp = report ? report.expected : 0;
  const raw = $('se-actual').value.trim();
  const v = parseFloat(raw);
  // no cash counted (optional) -> there is no difference to show
  $('se-diff').textContent = raw === '' || Number.isNaN(v) ? '-' : money(v - exp);
}

function openShiftEnd() {
  if (!Shift.state.shift || !report) return UI.alert('There is no open shift.');
  if (!Shift.canCloseCurrent()) return showNotice({ title: 'Not allowed', message: 'Only the person who started this shift, or a manager, can end it.' });
  $('se-expected').textContent = money(report.expected);
  $('se-actual').value = '';
  $('se-print').checked = true;
  $('btn-se-run').textContent = `RUN SHIFT END PROCESS ${fmtDate(new Date()).toUpperCase()}`;
  updateDiff();
  openSub('screen-shift-end');
}

async function runShiftEnd() {
  // Counting the cash is optional: an empty field closes the shift without a cash count.
  const raw = $('se-actual').value.trim();
  const counted = raw === '' ? null : parseFloat(raw);
  if (counted !== null && (Number.isNaN(counted) || counted < 0)) return UI.alert('Enter a valid cash amount, or leave the field empty to close without counting.');
  const sure = await UI.confirm('Are you sure want to complete shift end ?', { title: 'Shift end', okLabel: 'Complete' });
  if (!sure) return;
  const btn = $('btn-se-run');
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = 'CLOSING...';
  const snapshot = { ...report, actual: counted };
  try {
    const closed = await Shift.closeShift(counted, null);
    if (!closed) return;
    if ($('se-print').checked) printReport(snapshot);
    closeSubs();
    const diff = Number(closed.cash_variance) || 0;
    const cashLines = closed.actual_cash == null
      ? '\nCash count: skipped'
      : `\nCounted cash: ${money(closed.actual_cash)}\nDifference: ${diff > 0 ? '+' : ''}${money(diff)} ${Currency.code}`;
    const offlinePrefix = closed._offline ? 'You are offline. The shift was closed and saved on this device, and will sync automatically once the internet connection is restored.\n\n' : '';
    showNotice({
      title: closed._offline ? 'Shift closed offline' : 'Shift closed',
      message: `${offlinePrefix}Total sales: ${money(closed.totals?.total_sales)} ${Currency.code}\nExpected cash: ${money(closed.expected_cash)}${cashLines}`,
    });
    await refresh();
  } catch (err) {
    UI.alert(err.message || String(err));
  } finally {
    btn.disabled = false; btn.textContent = label;
  }
}

async function saveAction(type) {
  const btns = [$('btn-pay-in'), $('btn-pay-out')];
  const amountEl = $('inp-cash-action-amount');
  const noteEl = $('inp-cash-action-note');
  const amount = parseFloat(amountEl.value);
  if (!Shift.state.shift) return UI.alert('Start a shift before recording cash movements.');
  if (!navigator.onLine || !supabase) return UI.alert('Recording cash in/out needs an internet connection.');
  if (Number.isNaN(amount) || amount <= 0) return UI.alert('Enter an amount greater than 0.');
  if (type === 'out' && !noteEl.value.trim()) return UI.alert('Add a reason for the cash out.');
  btns.forEach((b) => { b.disabled = true; });
  try {
    const { error } = await supabase.from('cash_transactions').insert([{
      id: crypto.randomUUID(), shop_id: Auth.currentShop.id, cashier_id: Auth.currentUser.id,
      action_type: type, amount, note: noteEl.value.trim() || null, created_at: new Date().toISOString(),
    }]);
    if (error) throw error;
    amountEl.value = ''; noteEl.value = '';
    await refresh();
    $('dt-available').textContent = `${Currency.code} ${money(report ? report.expected : 0)}`;
    UI.toast(type === 'in' ? 'Paid in recorded' : 'Paid out recorded');
  } catch (err) {
    UI.alert('Could not record cash transaction: ' + (err.message || err));
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

const fmtDay = (d) => d.toLocaleDateString('en-US', { month: 'short', day: '2-digit' });
const fmtTime = (d) => d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
const CLOCK = '<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9.5"/><path d="M12 6.5V12l3.5 3.5"/></svg>';

// Shared by the live (online) list and the offline/fallback cache so both look the same.
function renderHistoryRows(rows) {
  if (!rows.length) return '<p class="cm-empty">No shifts found.</p>';
  return rows.map((x, i) => {
    const o = new Date(x.opened_at);
    const range = `${fmtTime(o)} - ${x.closed_at ? fmtTime(new Date(x.closed_at)) : 'Open'}`;
    const openedBy = esc(x.opened_by_name || '-');
    const people = x.closed_at
      ? `Opened by ${openedBy} &middot; Closed by ${esc(x.closed_by_name || x.closed_by_user || '-')}`
      : `Opened by ${openedBy}`;
    return `<button type="button" class="sh-item" data-i="${i}"><span class="sh-ico">${CLOCK}</span>
      <span class="sh-txt"><b>${esc(fmtDay(o))}</b><small>${esc(range)}</small><small class="sh-people">${people}</small></span></button>`;
  }).join('');
}

async function openHistory() {
  openSub('screen-shift-history');
  const box = $('sh-list');
  box.innerHTML = '<p class="cm-empty">Loading...</p>';

  if (!navigator.onLine || !supabase) {
    // Offline: fall back to the last-known 10 shifts cached on this device (see Shift._cacheShiftHistoryEntry
    // and SyncEngine._refreshShiftHistoryCache), newest first.
    historyRows = (await IDB.getShiftHistory()).sort((a, b) => new Date(b.opened_at) - new Date(a.opened_at));
    box.innerHTML = historyRows.length
      ? renderHistoryRows(historyRows) + '<p class="cm-empty">Offline: showing the last 10 shifts saved on this device.</p>'
      : '<p class="cm-empty">No shifts saved on this device yet. Connect to the internet to see shift history.</p>';
    return;
  }

  try {
    const { data, error } = await supabase.from('shifts').select('*').eq('shop_id', Auth.currentShop.id)
      .order('opened_at', { ascending: false }).limit(50);
    if (error) throw error;
    historyRows = data || [];
    box.innerHTML = renderHistoryRows(historyRows);
    // keep the offline "last 10" cache fresh too; never blocks or delays what is already on screen
    IDB.setShiftHistory(historyRows.slice(0, 10)).catch(() => {});
  } catch (err) {
    historyRows = await IDB.getShiftHistory();
    box.innerHTML = historyRows.length
      ? renderHistoryRows(historyRows) + `<p class="cm-empty">Could not reach the server (${esc(err.message || err)}). Showing the last 10 shifts saved on this device.</p>`
      : `<p class="cm-empty">Shift history is not available: ${esc(err.message || err)}</p>`;
  }
}

async function openShiftDetail(x) {
  openSub('screen-shift-detail');
  detailRep = null;
  const body = $('sd-body');
  body.innerHTML = '<p class="cm-empty">Loading...</p>';
  try {
    detailRep = await compute(x);
    render(detailRep, 'sd-body');
  } catch (err) {
    body.innerHTML = `<p class="cm-empty">${esc(err.message || err)}</p>`;
  }
}

// ---------------------------------------------------------------------------
// Printable shift report
// ---------------------------------------------------------------------------
function printReport(rep) {
  if (!rep) return UI.alert('Nothing to print: no shift is open.');
  const w = String(Prefs.get().paperWidth) === '80' ? 80 : 58;
  const r = (a, b, bold) => `<tr style="${bold ? 'font-weight:800;' : ''}"><td>${esc(a)}</td><td style="text-align:right;">${esc(b)}</td></tr>`;
  const pay = (o) => Object.keys(o).filter((k) => o[k]).map((k) => r(methodLabel(k), money(o[k]))).join('') || r('None', '-');
  const s = rep.shift;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Shift report</title>
  <style>@page{size:${w}mm auto;margin:2mm}body{font-family:monospace;font-size:${w === 80 ? 13 : 11}px;width:${w - 6}mm;margin:0 auto;color:#000}
  h3{text-align:center;margin:4px 0}h4{margin:10px 0 3px;border-bottom:1px dashed #000}table{width:100%;border-collapse:collapse}td{padding:1px 0}.c{text-align:center}</style></head><body>
  <h3>${esc(Auth.currentShop?.name || 'Shift report')}</h3><div class="c">SHIFT REPORT</div>
  <table>${r('Shift number', rep.number)}${r('Opened by', s.opened_by_name || '-')}${r('Opened', fmtDateTime(s.opened_at))}${r('Printed', fmtDateTime(new Date().toISOString()))}</table>
  <h4>Cash drawer</h4><table>${r('Starting cash', money(rep.start))}${r('Cash sale', money(rep.cashSale))}${r('Advance payment', money(rep.advance))}${r('Cash credit settlements', money(rep.creditSettle))}${r('Cash refund', money(rep.cashRefund))}${r('Paid in', money(rep.paidIn))}${r('Paid out', money(rep.paidOut))}${r('Expected cash', money(rep.expected), true)}${rep.actual != null ? r('Actual cash', money(rep.actual)) + r('Difference', money(rep.actual - rep.expected), true) : ''}</table>
  <h4>Sales summary</h4><table>${r('Gross sales', money(rep.gross), true)}${r('Refunds', money(rep.refunds))}${r('Discounts', money(rep.discounts))}${r('Credit note', money(rep.creditNote))}${r('Net sales', money(rep.net), true)}${r('Total tendered', money(rep.tendered), true)}</table>
  <h4>Payment type wise sale</h4><table>${pay(rep.bySale)}</table>
  <h4>Payment types wise refunds</h4><table>${pay(rep.byRefund)}</table>
  </body></html>`;
  printHtmlDoc(html);
}

// ---------------------------------------------------------------------------
export const CashMgmt = {
  refresh,
  init() {
    $('btn-cm-shift-end')?.addEventListener('click', openShiftEnd);
    $('btn-cm-drawer')?.addEventListener('click', () => {
      if (!Shift.state.shift) return UI.alert('Start a shift before recording cash movements.');
      $('dt-available').textContent = `${Currency.code} ${money(report ? report.expected : 0)}`;
      openSub('screen-drawer-txn');
    });
    $('btn-cm-history')?.addEventListener('click', openHistory);
    $('link-view-drawer-report')?.addEventListener('click', (e) => { e.preventDefault(); openDrawerReport(); });
    $('btn-cdr-print')?.addEventListener('click', printDrawerReport);
    $('btn-cdr-back')?.addEventListener('click', () => openSub('screen-drawer-txn'));
    $('btn-cm-print')?.addEventListener('click', () => printReport(report));
    $('se-actual')?.addEventListener('input', updateDiff);
    $('btn-se-run')?.addEventListener('click', runShiftEnd);
    $('btn-pay-in')?.addEventListener('click', () => saveAction('in'));
    $('btn-pay-out')?.addEventListener('click', () => saveAction('out'));
    $('sh-list')?.addEventListener('click', (e) => {
      const it = e.target.closest('.sh-item');
      if (it && historyRows[Number(it.dataset.i)]) openShiftDetail(historyRows[Number(it.dataset.i)]);
    });
    $('btn-sd-print')?.addEventListener('click', () => printReport(detailRep));
    $('btn-sd-back')?.addEventListener('click', () => openSub('screen-shift-history'));
    document.querySelectorAll('.btn-cm-sub-back:not(#btn-sd-back)').forEach((b) => b.addEventListener('click', closeSubs));
    window.addEventListener('popstate', closeSubs);   // device back button leaves these screens too
  },
};

// Receipt printing. The same receipt is built two ways:
//   - buildReceiptHtml(): for the phone's print dialog (and the PDF / share features)
//   - buildReceiptDoc():  for direct ESC/POS printing (Bluetooth, WiFi, RawBT) - see js/printing.js
// Layout is sized for 58mm or 80mm paper.
import { Auth } from './auth.js';
import { Currency } from './currency.js';
import { Prefs } from './prefs.js';
import { Doc, docFromHtml } from './escpos.js';
import { runJob, printToPrinter } from './printing.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const METHODS = { cash: 'Cash', mpesa: 'Mobile Money', card: 'Card' };

const addr = (c) => [c?.address, c?.city].map((s) => String(s || '').trim()).filter(Boolean).join(', ');

export function buildReceiptHtml(order, items, payments, paperWidth) {
  const w = String(paperWidth) === '80' ? 80 : 58;
  const printable = w === 80 ? 72 : 48;
  const font = w === 80 ? 12 : 11;
  const code = esc(Currency.code);
  const shop = Auth.currentShop || {};
  const cashier = order.cashier_id && order.cashier_id === Auth.currentUser?.id
    ? (Auth.currentProfile?.full_name || '') : '';
  const row = (l, r, bold) => `<div class="r${bold ? ' b' : ''}"><span>${l}</span><span>${r}</span></div>`;

  const cust = order.customer && order.customer.name ? order.customer : null;
  const custBlock = cust ? `<hr>
  ${row('Customer', esc(cust.name))}
  ${cust.phone ? row('Phone', esc(cust.phone)) : ''}
  ${addr(cust) ? `<div class="s">Address: ${esc(addr(cust))}</div>` : ''}
  ${cust.email ? `<div class="s">Email: ${esc(cust.email)}</div>` : ''}` : '';

  const lines = (items || []).map((i) => `
    <div class="it">${esc(i.product_name || 'Item')}</div>
    ${i.remark ? `<div class="s">Remark: ${esc(i.remark)}</div>` : ''}
    ${row(`${Number(i.quantity)} x ${Currency.fmt(i.unit_price)}`, Currency.fmt(i.total ?? Number(i.quantity) * Number(i.unit_price)))}`).join('');

  const pays = (payments || []).map((p) =>
    row(esc(METHODS[p.payment_method] || String(p.payment_method || '').toUpperCase()), Currency.fmt(p.amount)) +
    (p.reference_code ? `<div class="s">Ref: ${esc(p.reference_code)}</div>` : '')).join('');

  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(order.receipt_no)}</title>
<style>
  @page { size: ${w}mm auto; margin: 0; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 3mm ${(w - printable) / 2}mm 6mm; width: ${w}mm; font: ${font}px/1.35 'Courier New', monospace; color: #000; }
  .c { text-align: center; } .h { font-size: ${font + 3}px; font-weight: 700; }
  .s { font-size: ${font - 1}px; } .b { font-weight: 700; }
  .r { display: flex; justify-content: space-between; gap: 6px; }
  .it { margin-top: 4px; word-break: break-word; }
  hr { border: 0; border-top: 1px dashed #000; margin: 6px 0; }
</style></head><body>
  <div class="c h">${esc(shop.name || 'QuickSell POS')}</div>
  ${shop.address ? `<div class="c s">${esc(shop.address)}</div>` : ''}
  ${shop.phone ? `<div class="c s">Tel: ${esc(shop.phone)}</div>` : ''}
  <hr>
  ${row('Receipt', esc(order.receipt_no))}
  ${row('Date', esc(new Date(order.created_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })))}
  ${cashier ? row('Served by', esc(cashier)) : ''}
  ${custBlock}
  <hr>
  ${lines || '<div class="s">No item details</div>'}
  <hr>
  ${row('Subtotal', Currency.fmt(order.subtotal))}
  ${Number(order.discount_amount) ? row('Discount', '-' + Currency.fmt(order.discount_amount)) : ''}
  ${Number(order.tax_amount) ? row('Tax', Currency.fmt(order.tax_amount)) : ''}
  ${row(`TOTAL (${code})`, Currency.fmt(order.total), true)}
  <hr>
  ${pays}
  <hr>
  <div class="c">Thank you for shopping with us!</div>
</body></html>`;
}

// ---------------------------------------------------------------------------
// ESC/POS version of the receipt (same content as the HTML one above)
// ---------------------------------------------------------------------------
export function buildReceiptDoc(order, items, payments, chars, printer) {
  const d = new Doc(chars);
  const shop = Auth.currentShop || {};
  const cashier = order.cashier_id && order.cashier_id === Auth.currentUser?.id
    ? (Auth.currentProfile?.full_name || '') : '';

  d.center(shop.name || 'QuickSell POS', { bold: true, big: !!(printer && printer.styledHeader) });
  if (shop.address) d.center(shop.address);
  if (shop.phone) d.center('Tel: ' + shop.phone);
  d.rule();
  d.row('Receipt', String(order.receipt_no ?? ''));
  d.row('Date', new Date(order.created_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }));
  if (cashier) d.row('Served by', cashier);

  const cust = order.customer && order.customer.name ? order.customer : null;
  if (cust) {
    d.rule();
    d.row('Customer', cust.name);
    if (cust.phone) d.row('Phone', cust.phone);
    if (addr(cust)) d.text('Address: ' + addr(cust));
    if (cust.email) d.text('Email: ' + cust.email);
  }

  d.rule();
  if (!(items || []).length) d.text('No item details');
  (items || []).forEach((i) => {
    d.text(i.product_name || 'Item', { bold: true });
    if (i.remark) d.text('Remark: ' + i.remark);
    d.row(`${Number(i.quantity)} x ${Currency.fmt(i.unit_price)}`, Currency.fmt(i.total ?? Number(i.quantity) * Number(i.unit_price)));
  });

  d.rule();
  d.row('Subtotal', Currency.fmt(order.subtotal));
  if (Number(order.discount_amount)) d.row('Discount', '-' + Currency.fmt(order.discount_amount));
  if (Number(order.tax_amount)) d.row('Tax', Currency.fmt(order.tax_amount));
  d.row(`TOTAL (${Currency.code})`, Currency.fmt(order.total), { bold: true });
  d.rule();
  (payments || []).forEach((p) => {
    d.row(METHODS[p.payment_method] || String(p.payment_method || '').toUpperCase(), Currency.fmt(p.amount));
    if (p.reference_code) d.text('Ref: ' + p.reference_code);
  });
  d.rule();
  d.center('Thank you for shopping with us!');
  return d;
}

// ---------------------------------------------------------------------------
// printing entry points (used all over the app)
// ---------------------------------------------------------------------------
const paperOf = (printer) => (printer && printer.paperWidth) || Prefs.get().paperWidth;

function receiptJob(order, items, payments) {
  return {
    html: (printer) => buildReceiptHtml(order, items, payments, paperOf(printer)),
    doc: (chars, printer) => buildReceiptDoc(order, items, payments, chars, printer),
  };
}

// opts.auto: called right after a sale is paid (only printers with "Automatically print receipt" are used)
export function printReceipt(order, items, payments, opts = {}) {
  return runJob(receiptJob(order, items, payments), { auto: !!opts.auto });
}

// shift report, cash drawer report, refunds list... any HTML page: printed as text on thermal printers
export function printHtmlDoc(html) {
  return runJob({ html: () => html, doc: (chars) => docFromHtml(html, chars) }, { report: true });
}

// Test print for one printer (the Settings > Printers form passes the printer being edited).
// Throws when the printer cannot be reached.
export function printTestReceipt(printer) {
  const now = new Date().toISOString();
  const order = { receipt_no: 'TEST-0001', created_at: now, cashier_id: Auth.currentUser?.id, subtotal: 350, discount_amount: 0, tax_amount: 0, total: 350 };
  const items = [
    { product_name: 'Sample item A', quantity: 2, unit_price: 100, total: 200 },
    { product_name: 'Sample item B', quantity: 1, unit_price: 150, total: 150 },
  ];
  const payments = [{ payment_method: 'cash', amount: 350 }];
  const job = receiptJob(order, items, payments);
  if (printer) {
    // a line of digits shows how many characters fit on the paper
    const inner = job.doc;
    job.doc = (chars, pr) => {
      const d = inner(chars, pr);
      d.blank();
      d.center((pr && pr.name) ? `Printer: ${pr.name}` : 'Test print');
      d.text('1234567890'.repeat(10).slice(0, chars));
      d.center('Test print OK');
      return d;
    };
    return printToPrinter(printer, job);
  }
  return runJob(job, {});
}

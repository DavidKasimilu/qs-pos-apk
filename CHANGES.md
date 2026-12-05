# Optional closing cash + real printer support (v1.115.0)

## Run first
`supabase/03_optional_closing_cash.sql` - lets a shift close without a cash count (safe: only relaxes NOT NULL, never rewrites `close_shift`).
If closing without a count still fails with "The server still requires a cash count", send the output of STEP 1 in that file.

## 1. Shift end: cash counted is optional
- `js/cash-mgmt.js` (Cash management > Shift end) and `js/shift.js` (Shift popup > Close shift): an empty "Actual cash amount" closes the shift (sends `p_actual_cash = null`).
- The difference shows "-", the closing message says "Cash count: skipped", the printed shift report omits the Actual / Difference lines.

## 2. Printing
Printers saved in Settings > Printers are now real. Each printer has a **connection**:
| Connection | What it does |
|---|---|
| Bluetooth printer | Pick a paired printer; ESC/POS bytes go straight to it. No print dialog. |
| Network / WiFi | IP + port (9100); raw ESC/POS over TCP. |
| RawBT app | Hands ESC/POS to the RawBT app. |
| Phone print dialog | The previous behaviour (also the fallback, and what the web/PWA version uses). |

- New: `js/escpos.js` (layout model, ESC/POS text + image encoders, HTML-report -> text), `js/printing.js` (printer registry, model list, dispatch, retry / fallback dialog), `native/java/QSPrinterPlugin.java` (Bluetooth SPP, TCP, RawBT).
- `js/receipt.js`: receipts have an ESC/POS version; `printReceipt(..., { auto: true })` is used right after a sale (only printers with "Automatically print receipt"). Shift report, cash drawer report and refunds list print as text on thermal printers.
- Printer options: model (generic + EPSON, Star, SUNMI incl. built-in, Xprinter, Rongta, Munbyn, HPRT, Gprinter, Goojprt, Citizen, Posiflex, Blue Bamboo, Bixolon, Scangle, Zebra*), paper 58/80mm, characters per line, text or image print mode, styled header, cut paper, open cash drawer, auto print.
- If a printer cannot be reached the cashier gets Retry / Phone print / Close instead of a lost receipt.
- `scripts/patch-android.mjs`: Bluetooth permissions (Nearby devices on Android 12+), registers the printer plugin. `scripts/native-bridge.js`: exposes it as `window.QS_PRINTER`.
- `sw.js` (v29): new files added to the cache list.

*Zebra ZQ110 speaks ZPL/CPCL, not ESC/POS: it can only use the phone print dialog. Star printers must be in ESC/POS emulation mode.

---

# Customer screens, receipt customer details and remarks

## Run first
1. `supabase/01_customers_and_remarks.sql` (adds birthday / note / photo to customers, `remark` to order lines).
2. `supabase/02_public_receipt_with_customer.sql` (online receipt page shows customer + remarks; read its header first).
3. Email: see `supabase/EMAIL_FUNCTION_PATCH.md` (the `send-receipt` function is not in this repo).

## App changes (web/)
- `js/customers.js` (new): Select customer, Customer profile, Create / Edit customer (with photo sheet), Purchase history.
- `js/customer-db.js` (new): customer saves fall back safely if the SQL above has not been run yet (never blocks the sync queue).
- `index.html`: old customer modals replaced by the new screens (section 13).
- `css/mobile-screens.css`: styles for the new screens (`.cu-*`, `.cp-*`).
- `js/cart.js`: `Cart.setCustomer()`; `js/pos-layout.js`: remark shown under the item on the ticket.
- Customer icon becomes a user-check (tick) once a customer is on the receipt: main POS bar, View Items, Payment, tablet.
- `js/app.js`: receipt view shows Customer / Address / Phone / Email and item remarks; remarks and a customer snapshot are
  saved with the sale; Android back button knows the new screens; tapping a receipt in a customer's history opens it.
- `js/receipt.js`, `js/share.js`, `receipt.html`: print, Text, PDF, online link show customer details and remarks.
- `js/sync.js`: remarks and customers sync (online and offline queue).
- `sw.js`: new files added to the cache list (v28).

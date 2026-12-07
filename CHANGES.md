# Speed + offline shifts and receipts (v1.116.0)

## Run first (optional, recommended)
`supabase/04_speed_indexes.sql` - six `create index if not exists` lines. Nothing is changed or deleted; it only makes the shift and receipt screens answer faster as your data grows. No other SQL is needed.

## 1. Shifts opened offline now show everything in Cash management
- New `js/shift-report.js`: sales made on this device that have not synced yet are added to the shift figures (sales, payment types, discounts, expected cash). A shift opened offline therefore shows its real sales instead of zeros. The same numbers are used by the Shift popup and by the offline shift-close message.
- The shift number of an offline shift shows "Pending sync" until the server gives the real one (then it is remembered, no more lookup on every refresh).
- Cash entries (paid in / out) and the cash drawer report are kept on the device with the last synced figures, so they still open offline.

## 2. Last 10 shifts saved on the device (per store)
- `idb.js`: `upsertShiftHistory` / `replaceShiftHistory` keep the newest 10 shifts per store in ONE small transaction (no more "read everything, clear, write everything").
- A shift opened offline is no longer listed twice once it syncs; waiting offline shifts stay on top of the server list.
- The shift list opens instantly from the device and updates itself when the server answers.
- Background refresh of this list: was a server query every 30 s, now only after something really synced (or every 10 min at most).

## 3. Opened by / Closed by
- Names are saved with each shift and remembered on the device (`qs_pos_person_names`), also for people who only appear as an id in the server list. Shift list, Cash management, the Shift popup and the printed shift report all show who opened and who closed it, online and offline.

## 4. Receipts saved on the device (newest 50)
- `idb.js`: `saveReceipt` keeps the newest 50 (by time) and drops older ones in the same transaction; an index on `created_at` makes it cheap. Before, receipts were never removed and were read back in random order.
- Every sale (online or offline) and refund is saved. Past receipts / Refunds open instantly from the device, then refresh from the server. Offline sales still waiting to sync stay visible in the list even when you are back online.
- Online list asks for the newest 100 receipts (was 300 rows every time); choosing a day still shows up to 300.

## 5. General speed
- Cash management: opens at once from saved figures, then fetches fresh ones. Orders + payments come in ONE request (was 1 + one per 100 orders), shift number / orders / cash entries are requested together (was one after another).
- Every server request is cut off after 20 s (uploads 90 s) and shift / sale calls after 7-10 s, then the action is saved on the device. Before, a weak connection could freeze the screen for minutes.
- Starting the app shows the last known shift immediately instead of waiting for the server.
- Several screens asking for the shift at the same time now share one request.
- A sale: stock is updated in one transaction (was one per line), no full catalog reload and redraw after every sale.
- Background sync: nothing runs while the app is in the background; the 4 catalog tables are fetched together; screens redraw only when something really changed (before: every 30 s regardless); nothing happens when there is nothing to sync. The "last synced" mark only moves forward when all tables answered.
- Sync is safer: a sale the server already has is not retried forever; a shift close the server already has no longer blocks the queue.
- `sw.js` v31 (new file added to the cache list).

---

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

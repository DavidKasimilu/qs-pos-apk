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

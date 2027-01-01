# Front-end changes needed for the Midtown backend

For the developers of `midtown-admin` (manager app) and `midtown-hotel` (guest app). File paths are relative to each repo's root, on `master`.

The backend is built to the API your data layers already call, so most screens need no change. The items below are what remains.

API base: `https://midtown-fip9.onrender.com/api/v1`. Swagger is at `/api/docs` on the same host once the new version is deployed.

## Required before go-live

### 1. Guest app: set the API URL (config only)
`VITE_API_URL` is unset on Vercel, so `src/lib/api.js:3` falls back to `/api/v1`, which returns 404 there.

Set `VITE_API_URL=https://midtown-fip9.onrender.com/api/v1` on the Vercel project and redeploy.

### 2. Manager app: load the kitchen queue from the server
`src/store/HotelContext.jsx:17` keeps KOTs in session state because no list endpoint existed. Guest orders therefore never appear, and the queue is lost on refresh.

- Load: `GET /kots?status=PLACED` (also `PREPARING`, `ON_THE_WAY`). Each row has `id`, `number`, `items[{ name, price, qty, note }]`, `status`, `roomNumber`, `guestName`, `tableLabel`, `source`, `billTo`, `total`, `createdAt`.
- Update: `PATCH /kots/:id/status` with `{ "status": "PREPARING" }`. Status only moves forward, otherwise `409 INVALID_KOT_STATUS`.
- Remove the local-only list and the "Preparing" status it assumes.

### 3. Manager app: fix "Room charge" on restaurant bills
`src/store/HotelContext.jsx:271` sends `mode === 'Room charge' ? 'Cash' : mode`. A bill charged to a room is recorded as **cash received**, which overstates the day book.

When "Room charge" is chosen, post `POST /kots` with `stayId` and `billTo: "ROOM"` and skip `/bills/settle`. The screen needs a way to pick the in-house room. If that isn't wanted, remove the option from `src/screens/FoodScreen.jsx:158`.

### 4. Manager app: load attendance
`src/store/HotelContext.jsx:18` keeps marks per session, so they look blank after a refresh. Load them with `GET /attendance?date=YYYY-MM-DD`, which returns `[{ staffId, businessDate, mark }]`.

### 5. Manager app: send the working date at check-in
`src/store/HotelContext.jsx:169` doesn't send the date, so the server uses today. If the front desk has set a different working date, the stay starts on the wrong day.

Add `businessDate: form.date` to the `POST /stays` body.

### 6. Both apps: use the server's GST figures
Food GST is rounded to whole rupees in the apps but calculated to the paisa on the server. On ₹90 the apps show ₹5 and the server charges ₹4.50, so printed bills can differ from stored totals.

Show the `taxable`, `cgst`, `sgst` and `total` returned on each KOT and invoice. Keep the local figure only as a preview.

- Manager: `src/screens/FoodScreen.jsx:28`, `src/lib/print.js:35`, `src/lib/print.js:67`, `src/sheets/OpsSheets.jsx:311`
- Guest: `src/lib/selectors.js:8`

## New screens for features the backend now provides

### 7. Manager app: guest service requests
Guests can send requests, but no staff screen shows them.

- `GET /service-requests?status=SENT` returns `[{ id, stayId, roomNumber, guestName, key, label, note, status, createdAt }]`.
- `PATCH /service-requests/:id` with `{ "status": "IN_PROGRESS" }` or `"DONE"`.
- A `key` of `checkout` is a guest's check-out request.

### 8. Manager app: guest feedback (ADMIN and MANAGER)
`GET /feedback` returns `[{ stayId, roomNumber, guestName, rating, text, createdAt }]`. STAFF gets `403`, so show this only to ADMIN and MANAGER.

### 9. Manager app: optional owner tools
- User management: `GET /users`, `POST /users`, `PATCH /users/:id`.
- Tariff: `GET /room-types`, `PATCH /room-types/:id` with `{ "tariff": "2800.00" }`.
- Sign out everywhere: `POST /auth/logout`.
- Server reports: `GET /reports/:key?date=&format=xlsx`. The existing browser exports can stay.

## Recommended

### 10. Live updates with Socket.IO (both apps)
Neither app has a Socket.IO client. The guest app polls every 20 seconds and the manager app only reloads after its own actions, so new orders and requests don't appear on their own.

```js
import { io } from 'socket.io-client';
const socket = io('https://midtown-fip9.onrender.com', { auth: { token: accessToken } });
socket.on('kot.created', reload);
```

Staff receive all events. A guest receives only their own stay's `kot.*`, `stay.updated`, `folio.updated` and `service-request.*`. Payloads carry ids and status only, so refetch on receipt.

Other events: `room.status.changed`, `entry.created`, `entry.updated`, `daybook.closed`, `booking.created`.

### 11. Manager app: make check-in with advance one step
`src/store/HotelContext.jsx` calls `POST /stays` and then `PATCH /stays/:id` for the advance. If the second call fails, the guest is checked in with no advance. The toast shows the error, but staff need to re-enter the payment from Edit Stay. Check-out with a final payment has the same two-step pattern.

## Room categories, guest pricing and room shifts (manager and guest apps)

All additive: existing calls keep working.

**Rooms**
- `GET /rooms` now returns `category` (`AC` / `NON_AC`, or `null` on older rooms), `singleRate`, `doubleRate` (`rate` = `singleRate`) and `roomType.category`.
- `POST /rooms`: `{ number, floor, category, roomType: "AC Deluxe", singleRate, doubleRate }`. Both rates are required with a category. Errors: `TYPE_CATEGORY_MISMATCH`, `RATES_REQUIRED`. The old body still works.
- `PATCH /rooms/:id` (ADMIN): any of `category`, `roomType` or `roomTypeId`, `singleRate`, `doubleRate`. Stays in progress keep their rate.
- Types: `Non AC Standard`, `Non AC New Standard` (NON_AC); `AC Standard`, `AC Deluxe`, `AC Executive` (AC). The four original types stay, so existing rooms need moving to the new types.

**Stays**
- `POST /stays`: send `guests` (1–4). Any `rate` sent is ignored; the response has the server's rate.
- `PATCH /stays/:id`: `{ guests, businessDate }` reprices nights from `businessDate` onwards.
- `currentStay` (in `GET /rooms`) and every stay response include `guests`, `rate`, `nights`, `roomCharges[]` and `shifts[]`:
  - `roomCharges[]`: `{ label, roomNumber, guests, rate, nights, amount, billed }`, where `amount` = rate × nights before GST and `billed` = that plus 12% GST.
  - `shifts[]`: `{ fromRoomNumber, toRoomNumber, fromRate, toRate, kind, date, nightsBefore, adjustment }`.
- Check-out returns `bill: { roomCharges, food, otherCharges, payments, total }`.

**Room shift**
- Guest app: `POST /guest/service-requests` with `{ "key": "ROOM_SHIFT", "note": "..." }`. A second open one returns `409 SHIFT_REQUEST_OPEN`.
- Manager app: a ROOM_SHIFT request in the requests list gets two actions:
  - Shift: `POST /stays/:stayId/shift` with `{ requestId, toRoomId, guests, businessDate, time, reason }`. Errors: `400 INVALID_SHIFT_REQUEST`, `409 SHIFT_REQUEST_CLOSED`, `409 ROOM_NOT_VACANT`, `400 NO_NIGHTS_LEFT`.
  - Reject: `PATCH /service-requests/:id` with `{ "status": "REJECTED", "remark": "..." }`. The remark is required.
  - Marking a ROOM_SHIFT request `DONE` through `PATCH` returns `409 USE_SHIFT_ENDPOINT`.
- New request statuses `REJECTED` and `EXPIRED` (open shift requests expire at check-out). Show them, and the `remark`, in both apps.

## Business day, unified register and shortage (manager app)

**⚠️ Required at once:** after this backend deploys, every money action returns `409 DAY_NOT_OPEN` until someone starts a business day. That covers entries, expenses, stay payments, checkout, bills, online orders and request charges.

**Business day**
- `GET /business-day/current` returns `{ status: OPEN|CLOSED|NONE, businessDate, openedAt, openedByName, openingBalance, lastClosingBalance, lastClosedDate, suggestedNextDate }`. Show this in the header in place of the "Today" working-date picker.
- `POST /business-day/start` takes `{ businessDate, openingBalance, time, note }`. `note` is required when the opening balance differs from `lastClosingBalance`. Errors: `409 DAY_ALREADY_OPEN`, `409 DAY_ALREADY_CLOSED`, `400 NOTE_REQUIRED`. STAFF, MANAGER and ADMIN can start.
- `POST /business-day/close` takes `{ businessDate, countedCash, note, time }`. `note` is required when there's a shortage or excess (`400 NOTE_REQUIRED`). ADMIN and MANAGER only.
- `POST /business-day/reopen` takes `{ businessDate, note }`. ADMIN only.
- `GET /daybook?date=` adds `status, openedAt, openedByName, closedAt, closedByName, expectedCash, countedCash, shortage, closeNote`.
- `PATCH /daybook/opening` works only while that day is open and takes an optional `note`.

**Postings**
- The app's `businessDate` is ignored on new postings; the server stamps the open day. Keep sending it if convenient, or drop it.
- `POST /stays` takes an optional `advance: { amount, mode, time, narration }`. It's posted with the check-in, replacing the separate `PATCH` for the advance.
- `POST /stays/:id/checkout` takes `payment: { amount, mode, time, narration }`. The response has `shortfall` (amount still owed) and `bill`. Use this in place of a `PART_PAYMENT` before checkout.
- `POST /service-requests/:id/charge` takes `{ amount, billTo: ROOM|PAY_NOW, mode, time }`. `mode` is required for `PAY_NOW`. One charge per request.

**Register**
- `GET /daybook/register?date=` returns every money line sorted by time: `{ id, kind: entry|expense, source, time, roomNumber, guestName, phone, vehicle, type, mode, dc, amount, narration, shortfall }`.
- Sources: `MANUAL`, `CHECKIN`, `CHECKOUT`, `STAY_PAYMENT`, `RESTAURANT`, `ROOM_SERVICE`, `ONLINE`, `REQUEST`, `EXPENSE`, `REFUND`. This replaces the app's own merge of entries, cash and expenses in `src/api/mappers.js`.
- `GET /entries?date=` adds `source` and `shortfall`. Only `MANUAL` entries can be edited or deleted; others return `400 ENTRY_NOT_EDITABLE` naming their origin, so hide the edit button for them.
- `GET /expenses?date=` now includes `time`.
- `GET /expenses/summary?date=` returns `{ total, count, byHead[] }`.
- `GET /daybook/shortages?from=&to=` returns `{ days[], entries[] }` (ADMIN, MANAGER).

## Customers, ID documents, adding a guest (manager app)

**Check-in**
- Look the phone up first with `GET /customers/lookup?phone=`. It returns `{ customer: { id, name, phone, visits, hasDocument, documentType } }`, or `{ customer: null }` for a new phone.
- `POST /stays` takes an optional `customerId`. Without it, the server matches by phone or creates a customer.
- The response adds `customer: { id }`, and `stay.customerId`.
- Upload the ID afterwards with `POST /customers/:id/documents`, as `multipart/form-data` with fields `type` (`AADHAAR`, `DRIVING_LICENCE`, `PASSPORT`, `VOTER_ID`, `PAN` or `OTHER`), `number` (optional) and `file`.
  - Accepts JPG, PNG, WEBP, HEIC or PDF, at most 5 MB. The real file content is checked, not the extension.
  - Errors: `400 UNSUPPORTED_FILE`, `413` (file too large), `400 FILE_REQUIRED`.

**Documents**
- Every document comes back as `{ id, type, numberLast4, fileName, mimeType, size, fileUrl, fileUrlExpiresIn, createdAt }`. The full ID number is never returned.
- `fileUrl` is a path such as `/api/v1/files/customer-documents/…?exp=…&u=…&sig=…`. Put the API origin in front and use it directly in `<img>` or a new tab; it needs no token. It expires after 5 minutes, so refetch the customer for a fresh link.
- `DELETE /customers/:id/documents/:docId` is ADMIN and MANAGER only.

**Customers screen**
- `GET /customers?search=&filter=repeat|nodoc|all&limit=&cursor=` returns `[{ id, name, phone, email, visits, totalSpent, lastVisitAt, hasDocument, documentType }]`, newest visit first. Pass `meta.nextCursor` as `cursor` for the next page.
- `GET /customers/:id` returns the profile plus:
  - `documents[]`
  - `stays[]`: `{ id, role: MAIN|ADDED, roomNumber, roomType, checkInDate, checkOutDate, nights, guests, total, paid, balance, status }`
  - `payments[]`
- `PATCH /customers/:id` edits `{ name, phone, email, notes }`. A phone belonging to another customer returns `409 CUSTOMER_PHONE_EXISTS` with `existingCustomerId`; offer a merge.
- `POST /customers/:id/merge` takes `{ intoCustomerId }` (ADMIN, MANAGER) and moves stays and documents into the other customer.

**Add a guest to a stay**
- `POST /stays/:id/guests` takes `{ name, phone, guests (new total), businessDate, time }`. Any `rate` sent is ignored.
- The response is `{ stay, guest: { id, customerId }, adjustment }`. `adjustment` is (new rate − old rate) × nights left, before GST. No cash entry is made; the folio changes.
- Errors: `409 GUEST_LIMIT` (already 4, or more than 4), `400 INVALID_GUEST_COUNT` (not more than now), `409 STAY_NOT_IN_HOUSE`.
- `currentStay.guestList[]` in `GET /rooms` lists the added guests with the price change.

## Maintenance, room edit, split checkout, GST bills, bill prints (manager app)

**⚠️ GST change:** new check-ins are charged room GST at 5% (up to ₹7,500 a night) or 18% (above), added on top, in place of the flat 12%. Food stays at 5%; service-request charges now add 18%. Guests already checked in keep 12%. Show the server's figures; don't compute GST in the app.

**Maintenance**
- `PATCH /rooms/:id/status` takes `{ status: "MAINTENANCE", reason, expectedBackDate }`. It's allowed from VACANT or DIRTY; an occupied room returns `409 ROOM_OCCUPIED`.
- To end maintenance, send `{ status: "VACANT" }`. This clears the maintenance fields.
- `GET /rooms` returns `maintenanceReason` and `maintenanceUntil`.
- A maintenance room can't be checked into or shifted to (`409 ROOM_NOT_VACANT`), and isn't counted for bookings (`409 NO_ROOMS_AVAILABLE`).
- Room types gain `totalRooms` (rooms that can be sold) and `availableRooms` (VACANT or DIRTY now). This includes the guest app's `GET /public/room-types`.
- `GET /rooms/maintenance-history?roomId=` (ADMIN, MANAGER) lists past and current maintenance periods.

**Room edit**
- `POST /rooms` and `PATCH /rooms/:id` accept `features` (from the fixed list in `ROOM_FEATURES`: "AC", "TV", "Hot water / geyser", "Wi-Fi", "Attached bathroom", "Balcony", "Double bed", "Twin beds", "Extra bed available", "Fridge", "Sofa / seating", "Work desk", "Power backup", "Window view") and `description`.
- `PATCH /rooms/:id` also takes `floor`, `number` and `rate`:
  - `number` can only change while the room has no stays; otherwise `409 ROOM_HAS_STAYS`.
  - `rate` is the same as `singleRate`.
- Stays in progress keep their rate after a price change.

**Checkout with split payment**
- `POST /stays/:id/checkout` takes `{ payments: [{ mode, amount, time, narration }] }`, with 1–10 rows. Modes can repeat.
- Each row posts its own "Part payment" line; all rows and the checkout succeed or fail together.
- If the total collected is short, the last row carries `shortfall`.
- The response adds `entries[]` and `finalBill`.
- This replaces the separate `PATCH { payment }` calls before checkout. The single `payment` still works, but don't send both.

**Bill**
- `GET /stays/:id/bill` returns:
  - Header: `{ billNo, billDate, provisional, hotel: { name, gstin }, guest and room fields }`
  - `sections: [{ key: STAY|FOOD|OTHER, sac, gstRate, lines: [{ description, qty, rate, amount, gstRate }], taxable, cgst, sgst, total }]`
  - Totals: `taxable, cgst, sgst, total, payments: [{ mode, amount }], paid, balance`
- `billNo` is null (`provisional: true`) until check-out.
- `POST /bills/settle` now returns `taxable, cgst, sgst, gstPct, sac, gstin` too.

**Bill prints**
- `POST /stays/:id/bill-prints` takes `{ type: MANUAL|GENERATED, which: combined|stay|food|other|separate, amounts: { stay, food, other }, actualAmounts: { stay, food, other } }` and returns `201`. It records the print and changes nothing else.
- `GET /stays/:id/bill-prints` (ADMIN, MANAGER) lists them.
- The report `GET /reports/manual-bills?date=` lists manual bills printed that day.

## Guest app: one customer, many bookings

**Sign-in**
- `POST /auth/guest/request-otp` takes `{ phone }`. A `roomNumber` is accepted and ignored.
- `POST /auth/guest/verify-otp` takes `{ phone, otp }` and returns `{ accessToken, customer: { id, name, phone } }`. Any phone can sign in.
- Rate limits: `429 OTP_TOO_SOON` within 30 s of the last OTP, `429 TOO_MANY_REQUESTS` after 5 OTPs in 15 minutes.
- The token lasts 180 days and survives check-out. A bad token returns `401`.

**Endpoints** (customer token)
- `GET /guest/me`
- `GET /guest/bookings` returns `{ bookings: [...] }`, newest first. Each booking has `rooms[]`.
  - Rooms the desk hasn't assigned yet have `stayId: null` and `roomNumber: null`.
  - Each booking also has `billNos[]`.
- `GET /guest/bookings/:id/folio` returns lines with `roomNumber`. Another customer's booking returns `404`.
- `POST /guest/bookings` creates a booking with no OTP. It returns `{ booking: { id, ref, status, amount } }`.
- `POST /guest/orders` takes `{ stayId, items, billTo, note }` and returns `{ kot, roomNumber }`. `GET /guest/orders` gives each order a `roomNumber`.
- `POST /guest/service-requests` takes `{ key, note, stayIds }`. One request is made per room, with a shared batch.
  - Returns one row: `{ id (batch), key, label, status, note, remark, createdAt, rooms: [{ requestId, stayId, roomNumber, status }] }`.
  - The row's `status` is the room status if all rooms match, else the least finished one (SENT before IN_PROGRESS before DONE).
- `POST /guest/checkout-request` takes `{ note, stayIds }` and returns the same row shape.
- `POST /guest/feedback` takes `{ rating, text, bookingId }`.
- Errors:
  - `400 INVALID_STAY`: a room that isn't yours.
  - `400 STAY_NOT_ACTIVE`: a room that isn't checked in.
  - `400 STAY_REQUIRED`: an empty list.
  - `400 BOOKING_NOT_STAYED`: feedback before check-in.
- Removed: `GET /guest/stay` and `GET /guest/folio`.
- A visitor (public) token can no longer `POST /guest/bookings`; visitors use `POST /public/bookings` with an OTP.

## Room photos, menu/stock/staff creation, customer credit, expenses on credit (manager app)

**Photos**
- Room photos: `POST /rooms/:id/images` (multipart, field `file`) returns `{ id, url, sortOrder }`. `DELETE /rooms/:id/images/:imageId` removes one.
- Menu photo: `POST /menu/:id/photo` (multipart, field `file`) returns the item with `photoUrl`.
- Rules for both: JPG, PNG or WEBP, at most 5 MB. The real file content is checked. Errors: `400 UNSUPPORTED_FILE`, `413`.
- `GET /rooms` and the new `GET /rooms/:id` include `images: [{ id, url }]`.
- A `url` is a path (`/api/v1/files/images/…`): put the API origin in front. It's public, needs no token, and doesn't expire.

**Menu, stock, staff**
- `POST /menu` (ADMIN, MANAGER) takes `{ name, description, price, category, isVeg, available }`. A name already in that category, ignoring case, returns `409 MENU_ITEM_EXISTS`.
- `POST /stock` takes `{ item, category, unit, qty, minQty, rate }`. An opening quantity is recorded as an "Opening stock" movement. A duplicate name, ignoring case, returns `409 STOCK_ITEM_EXISTS`.
- `POST /staff` (ADMIN, MANAGER) takes `{ name, role, shift, phone, salary }`. `GET /staff` includes `phone`.

**Customer credit (udhaar)**
- `POST /customers/:id/credit` takes one of:
  - `{ kind: "CHARGE", amount, narration, businessDate, time }`: no money moves, and no open day is needed.
  - `{ kind: "PAYMENT", amount, mode, narration, time }`: needs an open day. It posts a receipt (`source: CUSTOMER_CREDIT`) on the open day.
- It returns `{ entry, creditBalance, receipt }`.
- Errors: `409 CREDIT_EXCEEDED` (more than is owed), `400 MODE_REQUIRED`.
- `GET /customers` items include `creditBalance` and `dueAmount`. `GET /customers?hasCredit=true` (or `hasDue=true`) lists only customers who owe money.
- **`dueAmount`** is what the customer owes, as a 2-decimal string (`"2600.00"`, `"0.00"` when nothing is due).
  - It equals credit (udhaar) charges minus payments against them. A charge is given with `POST /customers/:id/credit` or by moving a checkout's unpaid balance to credit.
  - `GET /customers/:id` returns the same field with the same value.
  - The figure is the customer's `creditBalance`, which is updated in the same transaction as every credit ledger entry. The list reads it straight from the customer record, so there's no per-customer query.
  - It never goes negative, because a payment above what's owed is refused (`409 CREDIT_EXCEEDED`). That's also why there is no `advanceBalance`.
  - It doesn't include the open folio of a stay in progress, because that is the stay's bill (`GET /stays/:id/bill`), not credit.
- **`sort=due_desc`:** lists the customers who owe most first. `meta.nextCursor` follows that order. The default `sort=recent` is by last visit.
- **Merge:** merging customers also moves the credit ledger and adds the balances together.
- `GET /customers/:id` adds `creditBalance` and `creditEntries[]`, newest first.
- `POST /stays/:id/checkout` takes `creditAmount` to move unpaid money onto the customer's credit. The bill shows it under payment mode `CREDIT`. More than is unpaid returns `400 CREDIT_TOO_HIGH`.

**Expenses on credit (udhari)**
- `POST /expenses` with `{ onCredit: true, vendor, dueDate, head, amount, time, narration }` and no `mode`. No money moves.
  - Errors: `400 VENDOR_REQUIRED`, `400 MODE_NOT_ALLOWED`. A normal (cash) expense still needs `mode`.
- In `GET /daybook/register`, a credit expense line has `informational: true`. **Leave it out of totals**; the day-book figures already do.
- `POST /expenses/:id/payments` takes `{ amount, mode, time, narration }` and needs an open day. It posts a DEBIT entry (`source: EXPENSE_PAYMENT`). More than is due returns `400 PAYMENT_TOO_HIGH`.
- `GET /expenses?status=DUE` lists every credit expense with money still due, across dates, for the Payables screen.
- Expenses now include `onCredit`, `paidAmount`, `dueAmount`, `dueDate` and `payments[]`.

**Reports:** `receivables` and `payables`, with ageing (0-30, 31-60, 61-90, 90+ days). Payables also shows overdue amounts and the next due date.

## One register row per check-out (manager app)

**Check-out is one call:** `POST /stays/:id/checkout` with:
```
{ time, narration,
  payments: [{ mode, amount }],
  adjustments: [{ kind, value, section, amount, reason }],
  creditAmount }
```
- **Idempotency:** send an `Idempotency-Key` header. A retry or double tap returns the first result and posts nothing twice.
- **Adjustments:**
  - `kind` is `DISCOUNT`, `COMPLIMENTARY` (both reduce the bill) or `HALF_DAY` (adds to the stay).
  - `section` is `STAY`, `FOOD` or `OTHER`.
  - `amount` is the change to the bill, GST included. GST follows the section's rate.
  - More off than the section's charges returns `400 ADJUSTMENT_TOO_HIGH`.
- **Response:** includes `settlement`, the register-row shape below.
- **Older apps:** `PATCH /stays/:id { payment }` just before check-out still works. Payments made in the two minutes before check-out join that check-out's row.

**Register row for a check-out** (in `GET /daybook/register`, `GET /entries`, customer `payments` and the daily and day-book reports):
```
{ id (settlement), kind: "entry", source: "CHECKOUT", type: "Check-out",
  time, roomNumber, guestName, phone, vehicle, stayId, customerId,
  mode: "CASH" | "MIXED" | null, dc: "CREDIT",
  amount (collected), billTotal, shortfall (null when fully paid), creditAmount,
  narration (what the user typed), payments: [{ mode, amount }] }
```
- There's no separate payment row and no zero-amount row any more. Build the "short by" text from `shortfall`.
- `GET /daybook` adds `checkoutShortfall` and `checkoutsShort`.
- Totals don't change: the per-mode ledger rows are still posted and used for the cash, UPI, card and bank totals and for expected cash.

## Occupancy pricing by room type (guest and manager apps)

**Room types** (in `GET /public/room-types`, `GET /guest/room-types` and `GET /room-types`)
- New fields `singleRate`, `doubleRate`, `additionalGuestRate`, all per night with GST excluded. They're numbers, and `tariff` equals `singleRate`.
- Types not priced yet return `null` rates, and booking them returns `409 NO_PRICE`.
- `POST /room-types` (ADMIN) takes `{ name, category, sleeps (1-4), singleRate, doubleRate, additionalGuestRate, beds, size, blurb, perks, sortOrder }`.
- `PATCH /room-types/:id` (ADMIN) takes any of the same fields. `tariff` is still accepted as the older name for `singleRate`.
- Rules: `doubleRate` must be at least `singleRate` (`400 INVALID_RATES`), and `additionalGuestRate` must be 0 or more.

**Pricing:** every booking is priced on the server.
- Guests are split evenly across rooms, earlier rooms first: 5 guests in 2 rooms is 3 + 2.
- Per room, per night: 1 guest pays `singleRate`, 2 pay `doubleRate`, and 3 or more pay `doubleRate + (guests − 2) × additionalGuestRate`.
- Errors: `400 TOO_FEW_GUESTS` (a room with no guest), `400 TOO_MANY_GUESTS` (more than rooms × sleeps).
- Front-desk `amount` is ignored, except for OTA sources (MakeMyTrip, Booking.com, Goibibo, Agoda, Airbnb), where it's required and kept.
- Bookings store `roomLines: [{ guests, rate }]`. In the guest app this is `booking.rooms[].guests` and `rooms[].rate`.
- At check-in against a booking, the booked rate is charged, even if the tariff changed since. If the desk changes the guest count, the booking's own price card is used.

**Quote:** `POST /public/bookings/quote` (no token) and `POST /guest/bookings/quote`.
- Body: `{ roomTypeId, rooms, pax, arrivalDate, departureDate }`.
- Returns `{ nights, perRoom: [{ guests, ratePerNight }], amount, gstIncluded: false }`.
- It uses the same calculation as the booking.

**GST:** all these rates and amounts exclude GST. GST is added at check-in on the folio: 5% for rooms up to ₹7,500 a night, 18% above. The bill (`GET /stays/:id/bill`) shows CGST and SGST separately.

## Room details and per-room extra-guest price (manager and guest apps)

**Room fields:** `POST /rooms` and `PATCH /rooms/:id` take `beds`, `blurb`, `size`, `sizeSqft`, `sleeps` and `additionalGuestPrice`.
- On `PATCH`, a missing field is left unchanged, and `null` or `""` clears it.
- `GET /rooms` and `GET /rooms/:id` return all six fields.
- Validation:
  - `sizeSqft`: null or more than 0.
  - `sleeps`: null or a whole number from 1 to 10.
  - `additionalGuestPrice`: null or 0 or more (a number or a string).
  - `blurb`: at most 500 characters. `beds` and `size`: at most 80.

**Pricing per room** (check-in, adding a guest, room shift):
- 1 guest pays the single rate. 2 or more pay the double rate, plus `(guests − 2) × (room.additionalGuestPrice ?? 300)`.
- A shift uses the **target** room's price and capacity.
- A rate sent by the app is ignored; the server's figure is used.
- Running stays keep their rate. A change to a room's price affects only future check-ins and future added guests.

**Capacity:** a room takes at most `sleeps` guests, or 4 when `sleeps` isn't set.
- Too many guests returns `400 TOO_MANY_GUESTS`, "Room 106 sleeps at most 3 guests".
- When adding a guest, it returns `409 GUEST_LIMIT` with the same message.

**Guest room types:** `GET /guest/room-types` and `GET /public/room-types` also return `additionalGuestPrice`, the same value as `additionalGuestRate`. `beds`, `blurb`, `size`, `sizeSqft` and `sleeps` were already there.

**Bookings** are by room type, since no room is chosen yet, so they use the room type's prices. At check-in, the booked rate is charged.

## Bookings with a line per room (guest, public and desk)

**Request:** `POST /guest/bookings`, `POST /public/bookings` (plus `otp`) and `POST /bookings` take:
```
{ guestName, phone, arrivalDate, departureDate, note, pax,
  rooms: [{ roomTypeId, guests }, ...] }
```
- Room types can be mixed in one booking.
- The older shape (`roomTypeId`, `rooms` as a number, `pax`) is still accepted. Guests are then split evenly, earlier rooms first.

**Validation**
- `400 BULK_BOOKING` for more than 10 rooms: "For bulk booking, please contact the front desk."
- `400 TOO_MANY_GUESTS`: "AC Standard sleeps 4 — max 4 guests per room".
- `400 PAX_MISMATCH` when `pax` isn't the sum of guests.
- `400 TOO_FEW_GUESTS` for an empty room.
- `409 NO_PRICE` for an unpriced room type, and `409 NO_ROOMS_AVAILABLE` for more rooms of a type than can be sold.
- Arrival can't be in the past, and the stay must be 1–30 nights. The front desk has no 30-night limit.
- Errors use the usual `{ statusCode, code, message }`.

**Pricing per line, per night:** 1 guest pays `singleRate`, 2 pay `doubleRate`, and 3 or more pay `doubleRate + (guests − 2) × additionalGuestRate`. The amount is the sum × nights, with GST excluded.

**Response**
```
{ booking: { id, ref, status, amount, nights,
  rooms: [{ lineId, stayId: null, roomTypeId, roomType, guests, rate }] } }
```
- `stayId` is null until the desk checks a room in. Check-in takes the booking's next free line of that room's type, else any free line, and charges its stored rate.
- `GET /guest/bookings` lists checked-in rooms with their `stayId`, and the rest with `stayId: null` and their `lineId`.

**Quote:** `POST /public/bookings/quote` and `POST /guest/bookings/quote` take `{ rooms: [{ roomTypeId, guests }], arrivalDate, departureDate }`. They return `{ nights, rooms: [{ roomTypeId, roomType, guests, ratePerNight }], amount }`; `perRoom` is the same list under its older name.

## Roles: ADMIN and MANAGER (manager app)

The owner account is now `ADMIN` (it was `OWNER`). Hiding controls in the app is not enough on its own; the API enforces every rule below. The role comes only from the verified token and the user record, never from a request body.

**Login:** `POST /auth/staff/login` returns `{ accessToken, refreshToken, user: { id, name, phone, email, role } }`, and the access token carries `role`. A token without a role, or with a role the user no longer has, gets `401 INVALID_TOKEN`; sign in again.

**ADMIN only.** Anyone else gets `403 { code: "FORBIDDEN", message: "Admin access required" }`:
- `POST /rooms`, `PATCH /rooms/:id` (prices, category and type, floor, features, description, beds, size, sleeps)
- `POST /rooms/:id/images`, `DELETE /rooms/:id/images/:imageId`
- `POST /room-types`, `PATCH /room-types/:id`
- `DELETE /rooms/:id` (new)

**Still open to MANAGER:** reading rooms, `PATCH /rooms/:id/status` and `POST /rooms/mark-all-clean`.

**`DELETE /rooms/:id`:**
- Returns `409 ROOM_IN_USE` while a guest is in the room. Check out or shift the guest first.
- A room with history (stays, register lines or maintenance) is soft-deleted. It drops out of `GET /rooms` and can't be checked into, but old bills and registers still show its number. The number can't be reused.
- A room with no history is removed for good.
- Returns `{ id, number, deleted: true, soft }`. Every delete is written to the audit log with who, when and which room. Sockets get `room.deleted` with `{ roomId, number }`.

**Day book and cash: MANAGER and STAFF see only the open business day.** This covers `GET /daybook`, `/daybook/register`, `/daybook/shortages`, `/entries`, `/expenses`, `/expenses/summary`, `/invoices`, `/online-orders` and `/reports/:key`.
- A `date`, `from` or `to` other than the open day returns `403 PAST_DATE_RESTRICTED`.
- With no date, the open day is used. Lists that used to cover every date (`/expenses`, `/expenses?status=DUE`, `/invoices`, `/online-orders`) show the open day only.
- With no day open, these answer empty data: `null` for `/daybook`, `[]` for the register and entries, an empty page for paged lists, and `rows: []` for reports.
- Changing another day returns `403 PAST_DATE_RESTRICTED`. This covers `PATCH` and `DELETE /entries/:id` for an entry from another day, `PATCH /daybook/opening` for another date, and `POST /invoices` dated another day.
- ADMIN can read any date. A closed day still can't be edited by anyone (`409 DAY_CLOSED`), so an ADMIN reopens it first.

## Photos on DigitalOcean Spaces

- **Uploads:** nothing changes for the apps. Uploads use the same endpoints, and every response still carries `url` / `photoUrl`.
- **Links:** with Spaces turned on, a photo's `url` is a full CDN link (`https://midtown-media.sgp1.cdn.digitaloceanspaces.com/images/<id>`) instead of `/api/v1/files/images/<id>`.
  - Use it as it is; don't prefix the API base URL when it already starts with `https://`.
  - Old relative links still work and redirect.
- **ID documents:** unchanged. They open only through the signed links from `GET /customers/:id`.

## Inventory: edit and delete stock items (manager app)

- **Units:** `unit` is free text, kept exactly as sent (kg, g, litre, ml, qty, pcs, box, packet, dozen, bottle, bag, carton, can, roll, set, pair, metre …). It was never limited to a list.
- **`PATCH /stock/:id` (ADMIN, MANAGER):** takes any of `{ item, category, unit, qty, minQty, rate }`.
  - `qty` is the stock level now. If it differs, an `ADJUSTMENT` movement for the difference (reason "Edited from inventory page", who and when) is written in the same transaction.
  - A name already used, in any case, returns `409 STOCK_ITEM_EXISTS`.
  - An empty name or a negative number returns `400`.
  - The response has the same shape as a row of `GET /stock`.
- **`DELETE /stock/:id` (ADMIN only):**
  - Returns `204`, or `404` if not found.
  - Soft delete (`deletedAt`, `deletedByUserId`): the item drops out of `GET /stock` and the stock report, and its movements stay.
  - The name can be used again.
  - The audit log keeps who, when, the item and its last quantity.
- **`POST /stock/:id/adjust`:** unchanged. A delta that would take stock below zero is refused with `409 INSUFFICIENT_STOCK`, not clamped. Movements now carry `type` (`OPENING` / `ADJUSTMENT`).

## Staff and attendance (manager app)

- **`GET /attendance?date=` or `?from=&to=`, with optional `&staffId=`:**
  - Returns `[{ staffId, businessDate, mark: "P" | "A" | "L", … }]`, one row per marked person-day.
  - Range errors: at most 366 days (`400 RANGE_TOO_LONG`), real dates only (`400 INVALID_DATE`), `from` not after `to` (`400 INVALID_RANGE`), and a date is required (`400 DATE_REQUIRED`).
  - Reading isn't limited to the open day for anyone, and rows of deleted staff are still returned.
- **`PUT /attendance { staffId, businessDate, mark }`:**
  - `mark` is `P`, `A` or `L`; `PRESENT`, `ABSENT` and `LEAVE` are accepted too, and stored as `P`/`A`/`L`.
  - The same person and date replaces the earlier mark, so there is only one row.
  - A future date returns `400 FUTURE_DATE`.
  - ADMIN can mark any past date. Others can mark the open day only (`403 PAST_DATE_RESTRICTED`).
  - An unknown or deleted staff member returns `404`.
  - Every change is audit-logged (`ATTENDANCE_MARK`) with the old and new mark.
- **`POST /attendance/bulk { businessDate, marks: [{ staffId, mark }] }`:** the same rules, all marks or none, and returns the rows.
- **`PATCH /staff/:id` (ADMIN, MANAGER):** takes any of `{ name, role, shift, phone, salary }`.
  - An empty name or a negative salary returns `400`. A phone must have 10 digits, or be `""`.
  - The response has the `GET /staff` shape.
- **`DELETE /staff/:id` (ADMIN only):**
  - Returns `204`, or `404` if not found.
  - Soft delete: the member drops out of `GET /staff` and can't get a new salary advance (`400 STAFF_NOT_FOUND`) or a new mark (`404`).
  - Their attendance and `GET /staff/:id/advances` remain.
  - Audit-logged.
- **`GET /staff`:** returns every live staff member, with phone, role, shift and salary, the same for ADMIN and MANAGER.

## Laundry (manager app)

Laundry routes are for ADMIN and MANAGER, except `GET /laundry/prices`, which the desk can read.

### `POST /laundry/orders`

- **Body:** `{ source, requestId?, stayId?, roomId?, guestName?, phone?, express?, expectedDate?, billTo, mode?, items: [{ name, service, qty, price }], amount?, note?, time? }`.
  - `source` is `ROOM_REQUEST`, `STAFF` or `WALK_IN`.
  - `service` is `WASH`, `IRON`, `WASH_IRON` or `DRY_CLEAN`.
  - `businessDate` is ignored: the order is taken on the open day.
- **Rules:**
  - `ROOM_REQUEST` needs `requestId`, and the stay comes from the request.
  - `STAFF` needs an in-house `stayId` (`400 STAY_REQUIRED` / `STAY_NOT_IN_HOUSE`).
  - `WALK_IN` needs `guestName` (`400 GUEST_NAME_REQUIRED`) and must be `PAY_NOW`.
  - `items` can't be empty.
- **Money, worked out on the server:**
  - `subtotal` = Σ qty × price.
  - `expressCharge` = subtotal × express % (50 by default; see prices below).
  - `amount` = subtotal + expressCharge.
  - GST is added like any other service (18% by default), giving `cgst`, `sgst` and `total`.
  - If you send `amount`, it must equal the server's figure, otherwise `400 AMOUNT_MISMATCH`.
  - `total` is what's charged at delivery.
- **From a request:**
  - The order is linked to the request, and the request moves to `IN_PROGRESS` and gets `laundryOrderId`.
  - A second live order for the same request returns `409 REQUEST_HAS_ORDER`.
  - The request must be a laundry one and still open.
- **On creation:** the status starts at `REQUESTED`, `number` is `LND-0001` and so on, and no money is posted.

### `GET /laundry/orders?status=&date=&stayId=&page=&limit=`

- **Response:** `{ data, meta }`, newest first. Each order has its items and `roomNumber`.
- **Which orders:**
  - ADMIN sees every order, or one business day with `date`.
  - MANAGER sees the open day plus every order not yet `DELIVERED` or `CANCELLED`, from any day. Another `date` returns `403 PAST_DATE_RESTRICTED`.

### `PATCH /laundry/orders/:id` with `{ status?, mode?, time?, items?, express?, amount?, expectedDate?, billTo?, note? }`

- **Status moves:** `REQUESTED → PICKED_UP → IN_PROCESS → READY → DELIVERED`, and steps may be skipped.
  - Going back returns `409 INVALID_STATUS_CHANGE`.
  - Any open order can be `CANCELLED`, but a `READY` one needs ADMIN (`403`).
  - `DELIVERED` and `CANCELLED` are final: `409 ORDER_CLOSED`.
- **Timestamps:** `pickedUpAt`, `readyAt`, `deliveredAt` and `cancelledAt` are set as the order moves.
- **Edits:** allowed only while the order is open. They reprice it, and an edit sent together with `DELIVERED` is applied first.
- **On `DELIVERED`:** the money is posted in the same transaction, exactly once.
  - `ROOM`: a "Laundry LND-0001" charge goes on the guest's folio, in the OTHER section with its GST. If the guest has checked out, the call returns `409 STAY_CLOSED`; switch to `billTo: PAY_NOW`.
  - `PAY_NOW`: a `CREDIT` day-book line (`type: "Laundry"`, `source: "LAUNDRY"`, narration "Laundry LND-0001") is posted on the open day, with `mode` from the order or the PATCH body (`400 MODE_REQUIRED` without one). With no day open, the call returns `409 DAY_NOT_OPEN`.
  - The linked request becomes `DONE` with the remark "Laundry delivered".
- **On `CANCELLED`:** nothing is posted. The linked request becomes `REJECTED` with the remark "Cancelled", and can be ordered again.
- **Picked up or moved on:** the linked request is `IN_PROGRESS`.
- **Audit:** every change is logged (`LAUNDRY_ORDER`).

### Prices

- **`GET /laundry/prices`:** returns `{ expressPct, items: [{ name, service, price }], custom }`. It's a built-in list (`custom: false`) until an ADMIN saves one.
- **`PUT /laundry/prices`:** ADMIN only. Body `{ expressPct, items: [{ name, service, price }] }`. `expressPct` is also what new orders use, and the `LAUNDRY_EXPRESS_PCT` env var sets the default.

### Service requests and reports

- **`GET /service-requests`:** laundry requests come with `roomNumber`, `guestName`, `note`, `createdAt` and `laundryOrderId` (`null` while no live order exists).
- **`GET /reports/summary`:**
  - Laundry paid at delivery is in `totalSales`, because it's a day-book credit.
  - Laundry billed to the room is counted when the guest pays at checkout.
  - The new `totalLaundry` is delivered orders' `total` by delivery day. It includes room-billed orders and never cancelled ones.
- **`GET /reports/entries`:** has `category=LAUNDRY`. Food totals are unaffected.
- **Deleting a stay** cancels its undelivered laundry orders.

## Withdraw entries (day book)

- **`POST /entries` with `type: "Withdraw"`:** the type is matched without case and stored and returned as `"Withdraw"`, with `source: "WITHDRAW"`.
  - `dc` is always `DEBIT`. It may be left out; `CREDIT` returns `400 WITHDRAW_IS_DEBIT`.
  - `mode` defaults to `BANK`; `CASH`, `UPI` and `CARD` also work.
  - `amount` must be above 0 (`400 AMOUNT_REQUIRED`).
  - `roomId`, `phone` and `vehicle` are optional. `guestName` is the person who withdrew.
- **Other entries:** `mode` and `dc` are still required (`400 MODE_REQUIRED` / `DC_REQUIRED`).
- **Rules:** the same as manual entries.
  - The duplicate check applies (`409 DUPLICATE_ENTRY`).
  - Withdrawals are posted on the open day only. Editing or deleting on a closed day returns `409 DAY_CLOSED`, and non-admins get `403` for another day.
  - Edits can't make it a credit.
  - Every create, edit and delete is audit-logged (`WITHDRAW`).
- **Day book:**
  - A withdrawal is a debit, so it lowers `closingBalance` and its mode's net.
  - `GET /daybook` adds `totalWithdraw`, the day's withdrawals, which are already inside `debits`.
  - `GET /daybook/register` shows each withdrawal as a `DEBIT` line with `source: "WITHDRAW"`.
- **Reports:**
  - `GET /reports/summary` doesn't count withdrawals as sales or expenses. It adds `totalWithdraw` for the range.
  - `GET /reports/entries` has a new `category=WITHDRAW`. Withdrawals are included under "All" and not under `EXPENSE` or `OTHER`.

## Bookings hold a room; PREBOOKED rooms (manager app)

### `POST /bookings` and `PATCH /bookings/:id`

- **`roomId`:** required on `POST /bookings` (`400 VALIDATION_ERROR` without it). The booking is for that one room, so `rooms` is 1. Send `pax` for the guests in it.
  - `roomTypeId` is optional, and must be the room's type when sent.
  - Guest-app and public booking requests still have no room until the desk assigns one, because they go through their own endpoints.
- **Availability rules:** a booking for `[arrivalDate, departureDate)` is refused with `409 ROOM_NOT_AVAILABLE` when:
  - the room is of another type;
  - it sleeps fewer than `pax` (its `sleeps`, default 4);
  - it is `OOO`;
  - it is under `MAINTENANCE` with no back date, or a back date after the arrival;
  - its current guest leaves after the arrival;
  - another `CONFIRMED` or `ARRIVING` booking of the room overlaps the dates.
- **How dates compare:** a departure and an arrival on the same day don't clash.
- **Transaction:** the check runs in one transaction that also writes to the room, so two desks booking the same room at once can't both succeed.
- **Moving a booking:** `PATCH { roomId }` moves the booking to another room, releasing the old one and holding the new one. The booking takes the new room's type and is repriced.
  - Once a room of the booking is checked in, the room is locked like the arrival date (`409 BOOKING_LOCKED`).
  - Changing the dates, guests or status back to `CONFIRMED`/`ARRIVING` checks the rules again.
- **Responses:** `GET /bookings` and the `PATCH` response include `roomId` and `roomNumber`.

### Room status `PREBOOKED` (set by the server only)

- **When it's set:** on the arrival day (the open business day), a `VACANT` room held by a `CONFIRMED` or `ARRIVING` booking becomes `PREBOOKED`.
  - This happens when the booking is saved, when the business day starts, and when the room is cleaned (`mark-all-clean`, or a manual status change back to `VACANT`).
  - An `OCCUPIED` room stays `OCCUPIED` and becomes `PREBOOKED` once checked out and cleaned.
  - Rooms booked for later dates stay `VACANT`.
- **Releasing:** cancelling, `NO_SHOW` (by hand or at day close), deleting the booking, or moving it to another room turns a `PREBOOKED` room back to `VACANT`. Check-in makes it `OCCUPIED`.
- **Walk-ins and shifts:**
  - A `PREBOOKED` room can't take a walk-in (`409 ROOM_NOT_AVAILABLE`) or a room shift (`409 ROOM_NOT_VACANT`).
  - A walk-in or shift whose nights overlap any future hold of the room is refused too (`409 ROOM_NOT_AVAILABLE`). Leaving on the hold's arrival day is fine.
- **Counts:** `PREBOOKED` rooms count as rooms of their type, but not as free rooms or occupied ones.

### `POST /stays` with `bookingId`

- **Room:** `roomId` may be left out, and the booking's room is used.
- **Booking:** the stay is linked to the booking, which becomes `CHECKED_IN`.
- **A different room:** if you send a `roomId` other than the booking's, the guest goes into that room (it must be `VACANT` and free for those nights). The booking moves to it, and its old room is released.

### `GET /rooms`

- **`prebooking`:** each room has `prebooking: { id, guestName, arrivalDate, departureDate, pax, status } | null`. This is the next `CONFIRMED` or `ARRIVING` booking holding the room that hasn't departed.

### `GET /rooms/available?from=&to=&roomTypeId=&guests=`

- **What it returns:** the rooms a booking for `[from, to)` could take, under the same rules as above.
- **Shape:** `[{ id, number, floor, roomTypeId, category, status, sleeps }]`.

## Booking no-shows (manager app)

- **New status:** `NO_SHOW`. It also appears in the guest app's booking list.
- **Automatic rule:** when a business day is closed, every `CONFIRMED` or `ARRIVING` booking arriving on or before that day becomes `NO_SHOW`. Each change gets its own audit entry (`BOOKING_NO_SHOW`) and a `booking.updated` socket event.
  - It runs in the same transaction as the close.
  - A booking with a checked-in room is never touched, and neither are `CHECKED_IN`, `CANCELLED` or `REQUESTED` bookings.
  - There's no separate nightly job: closing the day is the trigger.
- **Late arrival:** `POST /stays` with the `bookingId` still works for a `NO_SHOW` booking, and the booking becomes `CHECKED_IN`.
- **Reviving:** to bring a `NO_SHOW` booking back to `CONFIRMED` or `ARRIVING`, `PATCH /bookings/:id` must include the new `arrivalDate` (and the `departureDate` if needed). Without it the call returns `400 ARRIVAL_REQUIRED`. Staff can also set `NO_SHOW` by hand.
- **`GET /bookings` filters:**
  - `status` and `excludeStatus` each take one status or several, comma-separated, e.g. `?excludeStatus=CHECKED_IN,CANCELLED`.
  - `from` and `to` filter by arrival date, inclusive. `from` after `to` returns `400 INVALID_RANGE`.
  - `date` still means "arriving on this date".
  - The list is now sorted by arrival, soonest first.
- **Reports:** the summary's sales come from money actually received and its guests from actual check-ins, so a `NO_SHOW` booking is never counted. The "Bookings" report lists it with its status.

## KOTs: list, status and cancel (Restaurant & Orders screen)

### `GET /kots` (every staff role; non-admins get the open day only)

- **Filters:** `?date=&status=&stayId=&page=&limit=`. The response is `{ data: [...], meta: { page, limit, total } }`, newest first.
- **Date:** one business day, by default the open day (else today).
  - MANAGER asking for another date gets `403 PAST_DATE_RESTRICTED`.
  - An ADMIN filtering by `stayId` without a `date` gets every day.
- **Each row:**
  - `id`, `number` (still a number, e.g. `42`) and `displayNumber` (`"K-0042"`)
  - `stayId`, `roomNumber`, `guestName`, `tableLabel`, `billTo`, `waiterId`, `waiterName`, `status`
  - `taxable`, `cgst`, `sgst`, `total`, `businessDate`, `createdAt`, `note`
  - `items: [{ name, qty, price, note, menuItemId }]`. Items carry their name and price as they were when ordered.

### `PATCH /kots/:id` with `{ status }`

`PATCH /kots/:id/status` is the older path and still works.

- **Statuses:** `PLACED`, `PREPARING`, `READY`, `ON_THE_WAY`, `SERVED`, `CANCELLED`.
  - A new KOT starts as `PLACED`; show it as "Preparing" if you only use four steps.
  - `ON_THE_WAY` is used by the kitchen and guest apps for room service.
- **Moves:** forward only, and steps may be skipped. Going back returns `409 INVALID_KOT_STATUS`.
- **Cancelling:** allowed from any status before `SERVED`. The kitchen (`KITCHEN` role) can't cancel (`403`).
- **Final states:** a `SERVED` or `CANCELLED` KOT can't change: `409 KOT_CLOSED`.
- **Audit:** every change is logged (`KOT_STATUS`) with who, when, the old and new status, and any folio charge removed.

**On `CANCELLED`:**
- **ROOM bill:** the KOT's charge is removed from the guest's folio. If the guest has already checked out, the call returns `409 KOT_BILLED`, because that bill is closed.
- **PAY_NOW, already paid:** `409 KOT_SETTLED`. Refund it instead.
- **PAY_NOW, not paid:** the KOT is cancelled, and `POST /bills/settle` refuses it afterwards with `409 KOT_CANCELLED`.
- **Reports:** cancelled KOTs are left out of `totalFoodOrders` and `foodSales` in `GET /reports/summary`.

### Print Bill

No endpoint is needed while CGST and SGST are typed on the client and only printed. If the bill should be stored later, the plan is `POST /kots/:id/bill`:
- It would take `{ cgstAmount, sgstAmount }`, or better, let the server work out GST as it already does (`taxable`, `cgst` and `sgst` are on every KOT).
- It would give a bill number from the same per-year counter as room bills.
- It would keep the bill for audit.

## Online orders: no commission, status and cancel (manager app)

- **`POST /online-orders`:** takes `{ businessDate, platform, orderId, items, amount }`.
  - `amount` is the order value and the only money field. It is posted to the day book as a `BANK` receipt on the open day.
  - `commissionPct` is accepted from older apps and ignored.
  - In responses `payout` and `commissionPct` are `null`.
  - `businessDate` is ignored: the order goes to the open day, like every posting.
- **`GET /online-orders`:** each order has `id, platform, orderId, items, amount, status, time, businessDate`. `status` is one of `PREPARING`, `PICKED_UP`, `DELIVERED` or `CANCELLED`.
- **`PATCH /online-orders/:id`:** body `{ status }`. Same roles as creating an order, so MANAGER can use it.
  - Allowed moves: `PREPARING → PICKED_UP → DELIVERED`, with steps allowed to be skipped. Going back returns `409 INVALID_STATUS_CHANGE`.
  - `PREPARING` or `PICKED_UP` can move to `CANCELLED`.
  - A `DELIVERED` or `CANCELLED` order can't change: `409 ORDER_CLOSED`.
  - `DELIVERED` moves no money.
  - Every change is audit-logged with who, when, and the old and new status.
- **On `CANCELLED`:**
  - A receipt on the open day is voided with its cash line.
  - A receipt on an earlier, closed day is left as it is, and an opposite `BANK` line (`type: "Online order cancelled"`, linked by `reversalOf`) is posted on the open day. With no day open, the call returns `409 DAY_NOT_OPEN`.
  - Cancelled orders are left out of `totalSales`, `foodSales` and `totalFoodOrders` in `GET /reports/summary`.
- **"Online" report:** no longer has a "Net payout" column.

## Expenses: salary advance, edit and delete (manager app)

### Salary advance (`POST /expenses`)

- **`staffId`:** optional on any expense, and required when `head` is `"Salary advance"` (the match ignores case).
  - Without it the call returns `400 STAFF_REQUIRED`.
  - An unknown staff member returns `400 STAFF_NOT_FOUND`.
  - `onCredit: true` returns `400 ADVANCE_ON_CREDIT`, because an advance is paid now.
- **Stored and returned:** `staffId` is saved on the expense and returned by `GET /expenses`. `vendor` is stored exactly as you send it.
- **Advances per staff member:** `GET /staff/:id/advances` (ADMIN, MANAGER) returns `{ staffId, name, salary, total, advances: [{ id, businessDate, time, amount, mode, head, narration }] }`. Payroll can deduct `total`.
- **Salary:** `GET /staff` already returns `salary` for every staff member.

### `PATCH /expenses/:id` (ADMIN only; MANAGER gets `403`)

- **Body:** any of `{ head, vendor, staffId, amount, narration, mode, dueDate }`.
- **Response:** the updated expense, in the same shape as a row of `GET /expenses`. The audit log (`EXPENSE_UPDATE`) records the before and after values.
- **Open day only:** a closed day returns `409 DAY_CLOSED`. Any other day that isn't open returns `409 DAY_NOT_OPEN`. To correct a closed day, the ADMIN reopens it with `POST /business-day/reopen` first.
- **`onCredit`:** can't change, and a different value returns `400 ON_CREDIT_LOCKED`. Sending the same value is accepted.
- **Paid-now expense:** the cash line's amount, mode and head are rewritten in the same transaction, so the day book moves by exactly the difference. A `dueDate` returns `400`.
- **Credit expense:**
  - `mode` returns `400 MODE_NOT_ALLOWED`.
  - An `amount` below what's already been paid returns `409 EXPENSE_PAYMENTS_EXIST`.
  - Otherwise `dueAmount` is recalculated. `dueDate: null` clears the due date.

### `DELETE /expenses/:id` (ADMIN only)

- **Success:** `204`. A repeated call returns `404`. Same open-day rule as PATCH (`409 DAY_CLOSED`).
- **Soft delete:** the expense gets `deletedAt` and `deletedByUserId`. Its cash line is soft-deleted in the same transaction, so no orphan is left.
- **Where it disappears:** `GET /expenses` (including `status=DUE` and payables), `/daybook`, `/daybook/register` and every report.
- **Payments exist:** a credit expense with any payment made against it returns `409 EXPENSE_PAYMENTS_EXIST`. Those payments are day-book lines, possibly on other days, and aren't reversed automatically.
- **Audit:** the audit log (`EXPENSE_DELETE`) keeps who deleted it, when, and the expense as it was.

## Delete a stay created by mistake (manager app, Guest Management)

### `DELETE /stays/:id` (ADMIN only; MANAGER gets `403 FORBIDDEN "Admin access required"`)

- **Body:** optional `{ reason }`, which is kept in the audit log.
- **Success:** `204`, no body. Calling it again returns `404`.
- **Checked out:** a stay that has already checked out returns `409 STAY_CLOSED`.
- **Settled bill:** returns `409 STAY_HAS_PAYMENTS` when a KOT of the stay was paid at the desk, or a service was paid for (pay now). Check the guest out and refund instead.

Everything below happens in one transaction:
- **Money taken for the stay:** this covers the advance at check-in, part payments and refunds.
  - A line on the open day is voided together with its cash line, so the day book and cash go back to what they were.
  - A line on an earlier day is left untouched, because closed days are never edited. An opposite line (`type: "Stay voided"`, linked by `reversalOf`) is posted on the open day instead. If no day is open, the call returns `409 DAY_NOT_OPEN`.
- **Charges:** room charges and the rest of the folio are voided. These were never day-book money.
- **Open items:** open service requests and unpaid KOTs of the stay are voided.
- **Room:** goes back to `VACANT`.
- **Booking:** the booked room is freed, and the booking goes back to `CONFIRMED` if no other room of it is checked in. A walk-in's own one-room booking is voided.
- **Customer:** the customer's visit count goes down by one.
- **The stay itself:** becomes `CANCELLED` and is soft-deleted (`deletedAt`, `deletedByUserId`, `voidReason`). It drops out of `GET /rooms` (`currentStay`), `GET /stays/in-house`, customer history and reports.
- **Audit:** the audit log (`STAY_VOID`) records who, when, the stay, the room, the reason, and the lines voided or reversed.
- **Sockets:** a `stay.voided` event goes out with `{ stayId, roomId }`.

`GET /reports/summary` nets a reversal against the original payment, so `totalSales` doesn't count money that was given back.

### `PATCH /stays/:id` (edit form)

- **Accepted fields:** `guestName`, `phone`, `vehicle`, `guests`, `checkOut`, and an optional `payment: { kind: ADVANCE | PART_PAYMENT | REFUND, amount, mode, time, narration }`.
- **Guests:** at least 1, up to what the room sleeps (`sleeps`, 4 by default). A higher number returns `400 TOO_MANY_GUESTS`.
- **Repricing:** changing `guests` reprices the nights from today on. Changing `checkOut` changes the nights.
- **Response:** `{ stay, entry }`, where `entry` is the payment line or `null`.

## Edit and delete OTA bookings (manager app)

### `PATCH /bookings/:id` (ADMIN, MANAGER)

- **Body:** any of `{ source, ref, guestName, phone, roomTypeId, rooms, pax, arrivalDate, departureDate, amount, payment, status, note }`. A field you leave out stays as it is.
- **Response:** the updated booking, in the same shape as a row of `GET /bookings`.
- **Status:** one of `ARRIVING`, `CONFIRMED`, `CHECKED_IN`, `CANCELLED` or `NO_SHOW`.
- **Validation errors:**
  - `400 INVALID_DATES` unless departure is after arrival.
  - `400 VALIDATION_ERROR` for `rooms` below 1 or above 10, or a negative `amount`.
  - `409 BOOKING_EXISTS` when the `ref` is already used by another booking from the same source.
- **Repricing:**
  - Changing `roomTypeId`, `rooms` or `pax` reprices every room at today's tariff. `roomTypeId` moves every room to that type, and `pax` is split across the rooms.
  - Changing only the dates keeps each room's booked rate and changes the number of nights.
- **Amount:** only an OTA booking (MakeMyTrip, Booking.com, Goibibo, Agoda, Airbnb) takes `amount` from the client. Other bookings are priced by the server, the same as at create.
- **Phone:** a new phone links the booking to that customer, except for guest-app bookings, which stay with the customer who made them.
- **Locked fields:** once a room of the booking is checked in, changing `arrivalDate`, `rooms`, `roomTypeId` or `pax` returns `409 BOOKING_LOCKED`. Sending the same value as before is fine. Other fields, including departure, can still be edited.
- **Audit:** every edit is audit-logged with the before and after values.

### `DELETE /bookings/:id` (ADMIN only for now)

- **Success:** `204`, no body.
- **Not found:** `404` for an unknown or already-deleted booking.
- **Already used:** `409 BOOKING_IN_USE` once a room of the booking is checked in. Use `PATCH { status: "CANCELLED" }` instead.
- **Soft delete:** the booking gets `deletedAt` and drops out of `GET /bookings`. It stays in the database for reports and the audit trail.
- **Reference:** its OTA `ref` can be used again.
- **Audit:** the audit log records who deleted it, when, and which booking.
- **Sockets:** `booking.updated` and `booking.deleted` events go to hotel staff.

## Date-range reports (manager app)

Both endpoints take `from` and `to` as `YYYY-MM-DD` business dates, both inclusive.
- A missing end takes the value of the other one. With neither, the open business day is used.
- Errors are `400`: `INVALID_DATE` for a date that doesn't exist, `INVALID_RANGE` when `from` is after `to`, and `RANGE_TOO_LONG` for more than 366 days. A wrongly formatted date gets `VALIDATION_ERROR`.
- ADMIN and MANAGER can call them; STAFF gets `403`. ADMIN can use any range.
- For MANAGER, `from` and `to` must both be the open day; anything else gets `403 PAST_DATE_RESTRICTED`. With no day open, MANAGER gets zeros and an empty list.
- Money is returned as 2-decimal strings, as asked. This is unlike the rest of the API, which returns numbers.

### `GET /reports/summary?from=&to=`

The response is `{ totalSales, totalGuests, totalFoodOrders, totalExpenses, foodSales, totalWithdraw, totalLaundry }`. The fields are in `data`, and also repeated at the top level.

| Field | Rule used |
|---|---|
| `totalSales` | Sum of `CREDIT` register lines (room, food, online orders, service charges, manual receipts, udhaar paid back) in the range. Refunds and all debits are left out. Udhaar never reaches the register until it is paid, so it is counted once, on the day it's paid. A checkout's shortfall isn't counted. |
| `totalGuests` | Each stay counted once, on its check-in date, at the most guests it ever had. Adding a guest mid-stay doesn't count the stay twice. A room shift is the same stay. |
| `totalFoodOrders` | Restaurant and room-service KOTs plus online orders whose status doesn't contain "cancel". KOTs can't be cancelled, only deleted, and deleted ones are left out. |
| `totalExpenses` | Every expense by its date at its full amount, including ones on credit. Later payments of a credit expense aren't added again. |
| `foodSales` | KOT totals (GST included) plus online order `amount`. Cancelled orders aren't counted. |

### `GET /reports/entries?from=&to=&category=&page=1&limit=25`

- `category` is one of the following. Leave it out for all rows.
  - `ROOM`: check-in, checkout, stay payment, refund
  - `FOOD`: restaurant, room service, online
  - `EXPENSE`: expenses and expense payments
  - `OTHER`: manual entries, service requests, udhaar paid back, and the rest
- `limit` is 25 by default, at most 5000.
- Rows are register lines plus expenses, newest first: by `businessDate` descending, then `time` descending. Paging happens in the database.
- The response is as specified: `{ data: [...], total, page, limit, totals: { credit, debit } }`, plus the usual `meta`. `total` and `totals` cover the whole range and category.
- Each row has `id, businessDate, time, roomNumber, guestName, type, mode, dc, amount, narration, source, category`.
  - Expense rows have `source: "EXPENSE"`, the head as `type`, the vendor as `guestName`, and `onCredit`.
  - A checkout paid by split payment shows one row per payment.
- An expense bought on credit is listed but not counted in `totals.debit`, the same as in the day book. Its payments are the `EXPENSE_PAYMENT` rows, so counting both would add it twice. This is why `totals.debit` can be lower than `totalExpenses` in the summary.

## Behaviour to expect

- **Duplicate rule on stay payments:** a second payment of the same type and amount for the same guest, room and date returns `409 DUPLICATE_ENTRY` with `entryId`. This is the client's rule. Change the amount or edit the existing entry.
- **Closed days:** posting to a closed date returns `409 DAY_CLOSED` for everyone except ADMIN.
- **Date limits:** future dates, or dates over 7 days old, return `400` (`FUTURE_DATE`, `DATE_TOO_OLD`) unless ADMIN.
- **Rate at check-in:** only ADMIN can check in at a rate other than the room's; others get `403 RATE_OVERRIDE_FORBIDDEN`. The app's current behaviour of sending the room rate is fine.
- **Checked-out guests:** the guest's token returns `401 STAY_ENDED`, and the app's existing 401 handling signs them out.
- **Public booking errors:** `400` with `INVALID_OTP`, `BULK_BOOKING`, `INVALID_DATES` or `TOO_MANY_GUESTS`; `429` with `TOO_MANY_REQUESTS`. Show `message` as it is.
- **Guest booking list:** the backend has no endpoint for a guest to list their booking requests, so that list is lost on refresh.
- **Online orders:** each one posts its order value to the day book as a `BANK` receipt, and cancelling it takes that receipt back.

## Not tested yet

The backend's integration tests cover the API these apps call, but neither app has been run against it in a browser. Please check each screen once the backend is deployed.

## Bill GST rates per stay

`PUT /stays/:id/bill-tax` (ADMIN, MANAGER, STAFF) fixes the GST rates of the stay's bill, one per section. Each call overwrites the saved rates (no merge).

```json
{ "rates": { "stay": 5, "food": 5, "other": 18 } }
```

- Each rate is a JSON number from 0 to 100 with at most 2 decimals; all three keys are required, nothing else is accepted. The rate is total GST; the bill splits it half CGST, half SGST. A string such as `"5"` is a 400, so send numbers.
- 200: `{ data: { stayId, billTax: { stay, food, other }, updatedBy, updatedAt } }`.
- 400 `VALIDATION_ERROR`, 404 `NOT_FOUND` (unknown stay), 409 `STAY_CLOSED` (checked out). Show `message`.

`billTax` (`{ stay, food, other, updatedBy, updatedAt }`, or `null` if never saved) is on `GET /stays/:id` (new), `GET /stays/in-house`, the stays inside `GET /rooms`, and `GET /stays/:id/bill`. Non-null: open the sheet with the rates fixed. Null: show the defaults, unlocked.

What the rates change: only the tax breakup of `GET /stays/:id/bill`. Each section's total stays what the guest was charged; its taxable value, CGST and SGST are worked out again from that total at the fixed rate, and its line amounts are scaled to add up to the new taxable value. Totals, payments, balance, folio, day book and cash never change. `POST /stays/:id/bill-prints` records the rates in use (`billTax`) with each print.

## Portal changes: stamps, untaxed KOTs, online order edits, guest removal

Run `npm run migrate:portal-fields` once after deploy (writes the new nullable fields as null; idempotent). Dates are `YYYY-MM-DD` and must be real dates; times are 24-hour `HH:mm` hotel time (`00:00`–`23:59`), never UTC. A bad one is `400 VALIDATION_ERROR` with a readable `message`. Every `HH:mm` field in the API now refuses impossible times such as `25:00`.

### Check-in / check-out stamps

Every stay (`GET /stays/:id`, `GET /stays/in-house`, `GET /rooms` → `currentStay`, customer stay history, check-out result) returns `checkInDate`, `checkInTime`, `checkOutDate`, `checkOutTime`.

- `checkOutDate` is the planned date while in house and the actual one after check-out; `checkOut` stays the planned date.
- Older stays without stamps: `checkInDate` = the check-in date, `checkInTime` = the local time the stay was created, `checkOutTime` = the local check-out time if checked out, else null.
- `POST /stays`: `checkInDate`, `checkInTime` (default: now), `checkOutTime` (planned). Nights count from `businessDate`, else from `checkInDate`, else today.
- `PATCH /stays/:id`: `checkInDate`, `checkInTime`, `checkOutTime` (null clears; omitted = unchanged) and `checkOut` as before. Stamps never change nights, money or the folio; `checkOut` still changes nights, as it always did. Each change is audited (old and new).
- `POST /stays/:id/checkout`: `checkInDate`, `checkInTime`, `checkOutDate` (default today), `checkOutTime` (default now) become the final stamps. Check-out earlier than check-in is `400 CHECKOUT_BEFORE_CHECKIN` and nothing is saved. The day book still uses the open business day, whatever `businessDate` says.

### Stamps on day-book entries

`POST /entries` and `PATCH /entries/:id` take the same four fields; on PATCH `null` clears and an omitted field is unchanged. They are returned by `GET /entries`, `GET /daybook/register` and the entry in POST/PATCH responses. They never touch the stay and are not part of duplicate detection. A PATCH with only stamps also works on lines posted by check-in, checkout or bills (other fields on those lines stay `400 ENTRY_NOT_EDITABLE`), and only while the line's day is open.

### Restaurant KOTs without GST

New KOTs and table bills: `total` = Σ `qty × price`; `taxable` = total, `cgst` = `sgst` = 0. That exact amount goes to the room folio and the day book. `POST /bills/settle` returns `gstPct: 0` (older taxed KOTs keep their stored GST) and `restaurant: { name: "Jayka The Restaurant" }`. Old KOTs, bills and closed days are unchanged.

`GET /kots` (no `stayId`) returns the day's KOTs plus earlier KOTs of stays still in house; every row has `businessDate`, so count one day by filtering on it. `GET /kots?stayId=` returns every KOT of an in-house stay, whatever the date.

### Edit online orders

`PATCH /online-orders/:id` takes `status`, `platform`, `orderId`, `amount` (> 0) and `items` (replaces the list; omitted keeps it). A new `amount` updates the order's one register line in place.

- `409 ORDER_CANCELLED`: editing a cancelled order. Delivered orders can be edited.
- `409 DAY_CLOSED`: a new amount after the order's day was closed. Other fields still save.
- `409 ORDER_EXISTS`: the platform + order ID is taken.
- `400 CANCEL_SEPARATELY`: cancelling together with other changes.

### Remove a guest

`POST /stays/:id/guests/remove` with `{ guestId?, guests, rate?, reason?, businessDate?, time? }` returns `{ stay, adjustment }`.

- `guests` must be the current count minus one (`400 INVALID_GUEST_COUNT`), never below 1 (`400 LAST_GUEST`).
- The main guest can't be removed (`400 PRIMARY_GUEST`).
- `rate`, if sent, must equal the server's (`400 RATE_MISMATCH`).
- Nights from `businessDate` on are repriced; earlier nights keep their rate.
- Money already paid is left alone, so the balance can go negative (a credit). No refund is posted.

`currentStay.additionalGuests[]`: `{ id, name, phone, customerId, isPrimary, removedAt }`, main guest first.

### Names

Server-generated text says **Hotel Midtown** (bills, report exports) and **Jayka The Restaurant** (table bills). `HOTEL_NAME` and `RESTAURANT_NAME` override them.

## Portal changes, phase 2

Run once after deploy, **before anyone edits a menu item**: `npm run migrate:kot-item-categories`, then `npm run migrate:portal-fields` again (it now also covers `stay_guests.removedOn`). Both are idempotent.

### Account transfer

`ACCOUNT_TRANSFER` is a payment mode everywhere a mode is accepted (`PATCH /stays/:id` payments, checkout, `PATCH /entries/:id`, and others). It is returned as is by the day book, register, entries and customer payment history. It counts in receipts (`credits`, report totals) like `BANK`, and never in expected cash at day close.

### Stay summary

`GET /stays/:id/summary` (read only, 404 for an unknown stay) returns `{ guests, payments, changes }`. All three are always arrays.

- `guests`: the main guest first, then each added guest, removed ones too. Fields: `id`, `name`, `phone`, `isPrimary`, `documentType` (no ID number or file link), `addedAt` and `removedAt` (dates).
- `payments`: advances (`ADVANCE`), part payments (`PART_PAYMENT`), refunds (`REFUND`, `dc: DEBIT`) and check-out payments (`CHECKOUT`), in the order they were taken. Voided or deleted lines are left out. "Paid so far" = Σ CREDIT − Σ DEBIT.
- `changes`: oldest first. Each has `kind`, `label`, `amount` (signed effect on the balance, GST included), `fromRate`/`toRate` (rate changes only), `businessDate`, `time`, `byName` and `estimated`.
  - Kinds: `GUEST_ADDED`, `GUEST_REMOVED`, `ROOM_SHIFT`, `GUEST_COUNT_CHANGE` (Edit stay), `EXTRA_NIGHTS` (check-out date changed; also when shortened), `DISCOUNT`, `HALF_DAY`, `COMPLIMENTARY`.
  - `estimated: true`: a change from before this release, whose amount is worked out from what was logged.

`GET /kots?stayId=`, `GET /service-requests?stayId=` (new filter) and `GET /laundry/orders?stayId=` return every record of an in-house stay, from any day.

### Customer credit payments

`POST /customers/:id/credit` with `kind: "PAYMENT"`:

- `409 NO_CREDIT_DUE` when nothing is due: "No Credit Due currently. Receive payment only on the Due Credit."
- `409 CREDIT_EXCEEDED` when the amount is above the due. The message states the due.

Two payments at once can't overpay.

### Salary advances for one staff member

`GET /staff/:id/advances?month=YYYY-MM` returns `items: [{ id, amount, businessDate }]`: "Salary advance" expenses of that member in that month, at the amount paid. It is `[]` when there are none and `400 INVALID_MONTH` for a bad month. `advances` and `total` are still returned for older screens. `GET /attendance?from&to&staffId` returns every row in the range (up to 366 days).

### Menu edit and delete

- `PATCH /menu/:id` takes `name`, `description`, `price` (> 0), `category` (free text), `isVeg`, `available` and `photoUrl`. Omitted means kept; `photoUrl: null` removes the photo. Same name rule as create (`409 MENU_ITEM_EXISTS`). Returns the item.
- `DELETE /menu/:id` returns 204. It is a soft delete: the item leaves `GET /menu`, and its name can be used again.
- A new KOT with a deleted item is `409 ITEM_DELETED`, and the message names the item.
- KOT lines keep their own `name`, `price` and `category`, so edits and deletes never change past KOTs or bills.
- `GET /kots` items: `menuItemId`, `name`, `qty`, `price`, `category`.
- Edits and deletes are audited with old and new values.

## Portal changes, phase 4

### Guest address and GSTIN at check-in

`POST /stays` also takes `guestAddress` (≤ 500 characters, trimmed) and `guestGstin` (uppercased, a valid 15-character GSTIN). Both are optional; blank means none.

- **Stored on the stay as given.** They are returned as `guestAddress` / `guestGstin` on the stay, `GET /stays/:id` and `currentStay` in `GET /rooms`.
- **Profile copy.** A non-empty value is also copied to the customer (`address`, `gstin`). A blank never erases the profile. `PATCH /customers/:id` takes `address` and `gstin`, and there a blank or `null` clears them.
- **No effect on tax.** No amount changes.
- **Errors.** An invalid GSTIN or a too-long address returns `400 VALIDATION_ERROR` with a readable message.

### Picking an existing customer

- **Search.** `GET /customers?q=<text>&limit=20` searches every customer by part of the name (any case) or phone. `search=` still works.
- **Fields.** Search results, `GET /customers/:id` and `GET /customers/lookup` return `id`, `name`, `phone`, `address`, `gstin`, `lastVehicle`, `visits` and `hasDocument`. Detail and lookup also return `documents[]`.
- **Check-in.** `POST /stays` with `customerId` uses that customer; no new one is made, even if the name or phone was edited. An unknown id returns `404`.
- **Added guests.** `POST /stays/:id/guests` takes an optional `customerId`. It returns `guest.customerId`, and a guest with only a name now gets a customer too.

### Half day attendance

- **Marking.** `PUT /attendance` and `/attendance/bulk` accept `mark: "H"` (or `HALF_DAY`). `GET /attendance` returns `"H"`. The date rules are unchanged.
- **Monthly summary.** `GET /attendance/summary?month=YYYY-MM[&staffId=]` returns per staff `present`, `halfDays`, `absent`, `leave` and `presentDays`. A half day counts 0.5 in `presentDays`.
- **Report.** The staff report shows "Half day".

### ID documents (up to 3 per customer)

`POST /customers/:id/documents` is still **multipart**: field `file`, plus `type`, `label` (≤ 60 characters, optional), `number` and `fileName` (optional).

- **Labels.**
  - Several documents may share a `type`.
  - A label is unique per customer, ignoring case. Posting an existing label replaces that document; the response has `replaced: true`.
  - With no label, the type's name is used: "Aadhaar", "PAN card", "Driving licence", "Passport", "Voter ID" or "Other document".
- **Limit.** A fourth distinct label returns `400 DOCUMENT_LIMIT`: "A customer can have only 3 documents". Parallel uploads can't get past it. The minimum of 2 is not checked by the server.
- **Upload response.** The saved document, plus `replaced`, `documents[]` and `hasDocument`.
- **Document fields.** Each document has `id`, `type`, `label`, `number`, `fileUrl`, `fileName` and `createdAt`.
  - `number` is masked, `XXXX` + the last 4 characters. The full number is never returned.
  - `fileUrl` is a 5-minute signed link.
- **`fileUrl` in the request is not accepted.** ID documents are private, so the file itself must be uploaded. A JSON body with only `fileUrl` returns `400 FILE_REQUIRED`.

## GST only as entered by staff (phase 3)

The server no longer adds GST by itself. There is no default rate and no slab by room price.

- **Listed prices are before GST.** Room tariff, extra nights, extra guest, room shift, food, guest requests and laundry are all charged at their listed price.
- **GST is added only at the saved rates.**
  - `PUT /stays/:id/bill-tax` `{ "rates": { "stay", "food", "other" } }` saves them. 0 is valid.
  - GST is added on top per section: tax = section charges × rate / 100, rounded to 2 decimals, then split into CGST and SGST.
  - The balance changes at once.
  - `DELETE /stays/:id/bill-tax` clears the rates (`billTax: null`, no GST).
- **`currentStay.billTax`** in `GET /rooms` is `{ stay, food, other, updatedBy, updatedAt }`, or `null` if never saved.
- **Balance.** `currentStay.balance` = charges + GST at the saved rates + adjustments − payments + refunds. Show it as sent.
  - Example: stay 1075 + food 145 at 5% → 1281. At 0% or with no rate → 1220.
  - Checkout uses the same figure. Paying it exactly leaves no due and no customer credit.
- **Bill (`GET /stays/:id/bill`).**
  - Each section's `taxable` is its listed charges.
  - `cgst` and `sgst` come from the saved rate, and `gstRate` is the saved rate (0 if none).
  - Line items carry the section rate.
- **Checkout `bill` breakdown** has a new `gst` field.
- **Adjustments** (discount, half day, complimentary) are taken as entered. No GST is added to or taken out of them.
- **Paid now.** Laundry and guest requests paid on the spot are charged their price, with no GST.

### Manual invoices: GST only as entered

`POST /invoices`: each line takes an optional `gstPct` (0–100, at most 2 decimals).

- **No fixed rate.** Without `gstPct` the line has no GST. ROOM and FOOD lines no longer get 12% or 5% automatically.
- **`kind` only sets the SAC code:** ROOM is 996311, FOOD is 996331.
- **Errors.** An invalid `gstPct` returns `400 VALIDATION_ERROR`.
- **Discounts.** Checkout adjustments (discount, half day, complimentary) come off after GST, exactly as entered.

### Discounts during the stay

`PATCH /stays/:id` accepts `adjustments`, the same array as at checkout:

```json
{ "adjustments": [{ "kind": "DISCOUNT_FLAT", "value": "100.00", "section": "all", "amount": "100.00", "businessDate": "2026-12-08", "time": "11:33" }] }
```

- **`kind`:**
  - `DISCOUNT`, `DISCOUNT_FLAT` and `DISCOUNT_PERCENT` are all a discount, and `amount` is what comes off.
  - `HALF_DAY` adds, and is always on the stay.
  - `COMPLIMENTARY` waives.
- **`section`:** `stay`, `food`, `other` or `all` (any case). `all` is the whole bill and is shown with the stay on the bill.
- **`amount`:** the balance changes by exactly this. It comes off after GST; no GST is added or removed.
- **Optional fields:** `value`, `reason`, `businessDate` and `time` are kept for the record. Without a `reason` the line reads "Discount: whole bill".
- **Errors.**
  - More than the section (or bill) total returns `400 ADJUSTMENT_TOO_HIGH`, and the message gives the limit.
  - An unknown kind or section returns `400 VALIDATION_ERROR`.
- **Visibility.** Each adjustment is audited and shows in the stay summary.

## Restaurant bills: amount received, one-call bills, waiter, reprint

### `POST /bills/settle`: optional `amount`

```json
{ "kotIds": ["…"], "mode": "UPI", "time": "13:05", "amount": "400.00", "customerName": "Mr Rao" }
```

- **`amount`** (optional) is the money actually taken. Send it only when it differs from the menu total.
  - The register gets `amount`.
  - The difference from the menu total is kept as a `DISCOUNT` (less taken) or an `EXTRA_CHARGE` (more taken), and is audited.
  - It must be more than 0, with at most 2 decimals. Zero, negative or badly formed values return `400 VALIDATION_ERROR`, and nothing is settled.
  - Without it, the register gets the menu total, as before.
- **`customerName`** (optional) is the name for the register line. Without it the line uses the table, or the room's guest for room service.
- **Register.** Each settlement makes exactly one register line, whatever the number of KOTs.
  - The line has the open business day, `time`, `mode`, the amount and the name.
  - Its `type` is `Restaurant` (or `Room service` for room orders paid on delivery).
  - Its narration reads `Restaurant sale: KOT #12, #13`, plus `(menu 450.00, discount 50.00)` when there is a difference.
- **Response.** Everything it had before, plus:
  - `total`: still the menu total;
  - `menuTotal`;
  - `amount`: what was received. **Print this.**
  - `difference`: `amount − menuTotal`, for example `"-50.00"`;
  - `adjustment`: `NONE`, `DISCOUNT` or `EXTRA_CHARGE`;
  - `mode`, `time`, `settlement`.

### New `POST /bills`: create and settle in one call (desk)

The same body as `POST /kots` (`tableLabel` or `stayId`, `items`, `waiterId`, `note`; `billTo` is always pay-now), plus the settle fields (`mode`, `time`, `amount?`, `customerName?`) and a **`requestId`**:

```json
{ "requestId": "3f6c2a7e-8a1b-4c55-9d0e-2b7f1c9a4e10", "tableLabel": "T4", "items": [{ "menuItemId": "…", "qty": 2 }],
  "waiterId": "…", "mode": "CASH", "time": "20:10", "amount": "400.00" }
```

- **One transaction.** The KOT and its settlement are saved together. If anything fails, nothing is saved, so there is never an unpaid half order.
- **`requestId`.**
  - Make a new one for each bill (a UUID is ideal), and send the same one on every retry of that bill. It must be 8–100 letters, digits, `-` or `_`.
  - It can also be sent as an `Idempotency-Key` header.
  - A retry with an id already used returns the first bill with `replayed: true` and posts nothing. This holds even when the requests arrive at the same moment.
  - Without one: `400 REQUEST_ID_REQUIRED`.
- **Response.** `{ kot, …everything /bills/settle returns, replayed }`.
- **Open day.** It needs an open business day, like settle.

### Waiter

`POST /kots` (and `POST /bills`) save `waiterId` on every order, pay-now included. Send it, and `GET /kots` returns `waiterName`. An unknown waiter returns `404`.

### Reprint

Each settled KOT in `GET /kots` now has:

- `amountReceived`: the money taken for its bill;
- `settlement`: `{ amount, menuTotal, difference, adjustment, mode, businessDate, time, name, kotNumbers, entryId }`.

Reprints should print `amountReceived` (falling back to `total` when it is `null`, which means not yet settled, or settled before this change).

## Early check-in counts from the previous night

A check-in stamped before **08:00** counts from the previous night. For example, `checkInDate: 2026-12-06, checkInTime: 01:00` gives `checkIn: 2026-12-05`.

- **Nights.** Nights count from that date. With `checkOut: 2026-12-07`, that is 2 nights: the 5th and the 6th.
- **Stamps.** The stamp itself stays as sent (`checkInDate` 6th, `checkInTime` 01:00), so the bill still shows when the guest arrived.
- **Business day.** If the business day sent is already the previous date (the 5th was never closed), nothing shifts again.
- **Night count instead of dates.** If the app sends `nights` without a `checkOut`, the early night is one of them.
- **Setting.** The cutoff is the server setting `EARLY_CHECK_IN_BEFORE` (default `08:00`; `00:00` turns it off).
- **Scope.** Only check-in uses this rule. Editing the stamps later with `PATCH /stays/:id` doesn't move nights, as before.

## Early check-out (phase 5)

### Shorten a stay: `PATCH /stays/:id`

```json
{ "checkInDate": "2026-12-10", "checkInTime": "12:00", "checkOutDate": "2026-12-12", "checkOutTime": "11:00",
  "checkOut": "2026-12-12", "earlyCheckout": true, "billedNights": 2 }
```

- **New fields:**
  - `earlyCheckout` (boolean);
  - `billedNights` (integer, 1 or more);
  - `checkOutDate` (the same as `checkOut`, and used when `checkOut` is absent).
- **Nights.** The server works them out as check-out − the stay's arrival date, at least 1. The arrival date is already the previous date for an arrival before 08:00.
- **Errors.**
  - A `billedNights` that doesn't match returns `400 BILLED_NIGHTS_MISMATCH`, for example "Arrival 2026-12-10 to check-out 2026-12-12 is 2 nights, not 3".
  - With `earlyCheckout`, more nights than the stay has now returns `400 EARLY_CHECKOUT_LONGER`.
- **What gets saved.**
  - The first shortening saves `bookedNights` and `bookedCheckOutDate`. They are never overwritten afterwards.
  - `nights` and `checkOut` become the new values. The guest stays checked in until `POST /stays/:id/checkout`.
- **Re-pricing**, in the same transaction:
  - Nights come off the end of the stay. Every night left keeps the room, rate and guest count it was charged at.
  - A later room shift or added guest with no night left loses its charge. Each shift's and added guest's `adjustment` and `nightsLeft` now count only billed nights.
  - GST at the saved rates follows the new room charge.
  - Food, laundry and request charges, payments and day book entries are not touched.
- **Balance.** It can go **negative** (a refund is due) and is never clamped to 0.
- **Audit and availability.** The change is audited with who, old and new nights, and old and new total. The room's later dates are free for bookings at once.

### Refund, then check-out

- **Refund.** Send `PATCH /stays/:id` with `{ "payment": { "kind": "REFUND", "amount": "1000.00", "mode": "CASH", "time": "10:50" } }`. It posts a debit on the open business day and brings the balance back to 0.
- **Check-out.** `POST /stays/:id/checkout` bills the shortened nights and total as they are. It stores the actual `checkOutDate` and `checkOutTime` from the request.
- **No PATCH sent.** All booked nights stay billed, even when `checkOutDate` is earlier. Check-out never lowers the charge by itself.

### History

`bookedNights` is the original number of nights, and is `null` when the stay was never shortened. It appears in:

- `GET /rooms`: `currentStay.bookedNights` (and `bookedCheckOutDate`);
- `GET /stays/:id` and every stay view;
- `GET /customers/:id` → `stays[]`, where `nights` is billed, `total` is final and `checkOutDate` is actual;
- `GET /stays/:id/summary`, which now also returns `nights`, `bookedNights`, `checkOutDate` and `total`.

In the summary, a shortening shows in `changes` with `kind: "EARLY_CHECKOUT"`.

Reports already use `nights`, `checkOut` and the folio, so they follow the billed nights.

### Migration

`npm run migrate:early-checkout`:

- sets `bookedNights` and `bookedCheckOutDate` to `null` on older stays;
- writes `early-checkout-report.csv`, listing checked-out stays that left before their billed nights were over. Those stays are not changed.

## Invoice numbers (phase 6)

Every checked-out stay gets `invoiceNo`: `MTH-000001`, `MTH-000002`, and so on. The server makes the string.

- **Rules.**
  - One number per stay, never changed and never given to another stay.
  - The numbers run without gaps, even when two devices ask at the same moment.
  - A failed check-out uses up no number.
- **`POST /stays/:id/invoice-number`** (no body; desk roles, like check-out) → `{ "invoiceNo": "MTH-000001" }`.
  - Call it when staff press print. The first call gives the next number, and later calls return the same one.
  - It works for in-house and checked-out stays.
  - An unknown or deleted stay returns `404`.
- **`POST /stays/:id/checkout`**: gives a number in the same transaction if the stay has none, and keeps the printed one otherwise. The response has `invoiceNo` at the top level and on `stay`.
- **Where it is returned** (`null` until a number is given):
  - `GET /rooms` → `currentStay.invoiceNo`;
  - every stay view;
  - `GET /stays/:id/bill`;
  - `GET /customers/:id` → `stays[].invoiceNo`;
  - `GET /stays/:id/summary`.

  `/customers/lookup` returns no stay history, so it has no number.
- **Deleted stays.** `DELETE /stays/:id` keeps the stay's number on the deleted record, with `invoiceCancelledAt` and `invoiceCancelledByUserId`, and in the audit log (`cancelledInvoiceNo`). The number is never reused.
- **The older `billNo`** (`MTH/2026-27/00123`) is still given at check-out, as before.
- **Migration.** `npm run migrate:invoice-numbers` adds the empty fields and the unique index, and prints the next number. Past check-outs are not numbered.

## Bookings: complete, sorted, with a correct status (phase 7)

### Why lists looked wrong

- **Rows missing.** `GET /bookings` returned only 200 rows by default (`limit` 200), so older bookings dropped off once there were more than 200.
- **Order.** Bookings were sorted by arrival date only, oldest first, so past and cancelled bookings came before upcoming ones.
- **Statuses.** A booking that never arrived became `NO_SHOW` only when its business day was closed. If days weren't closed, past bookings stayed `CONFIRMED` and kept holding their room.

### Statuses

- **`EXPIRED`** replaces `NO_SHOW`. A `CONFIRMED` or `ARRIVING` booking that wasn't checked in expires once its `arrivalDate` is before the business date (the open day, else today in IST). It is not expired on the arrival date itself.
  - Expiry happens on every `GET /bookings` and `PATCH /bookings/:id`, and when a business day starts or closes, so missed days catch up.
  - `expiredOn` is the business date it expired on.
  - `NO_SHOW` is still accepted wherever a status is sent (filters, `PATCH`), and means `EXPIRED`.
  - The guest app still shows `NO_SHOW`.
- **Rooms.** An expired booking holds no room, even before it is marked expired.
- **Revival.** Changing an expired booking's `arrivalDate` to today or later sets it back to `ARRIVING` (and holds its room again).
- **Check-in.** `POST /stays` with `bookingId` sets the booking to `CHECKED_IN`, as before. Checked-in, checked-out and cancelled bookings never expire.

### `GET /bookings`

- **Everything by default.** With no parameters, every booking comes back. Paging happens only when `page` or `limit` is sent.
- **Order:**
  - first upcoming ones (`REQUESTED`, `CONFIRMED` or `ARRIVING` with arrival today or later), soonest arrival first;
  - then the rest (expired, cancelled, checked in or out), latest arrival first;
  - ties by `guestName`.
- **`?view=`:**
  - `upcoming`: includes today; excludes checked-in, cancelled and expired bookings;
  - `expired`;
  - `cancelled`.
- **Filters.** `status`, `excludeStatus`, `date`, `from` and `to` still work.
- **Rows.** Each row has `id`, `source`, `ref`, `guestName`, `phone`, `roomId`, `roomNumber`, `roomTypeId`, `rooms`, `pax`, `arrivalDate`, `departureDate` (plain `YYYY-MM-DD`), `amount`, `payment`, `note`, `status` and `expiredOn`.

### Validation (`POST` and `PATCH /bookings`)

- **New bookings.** An arrival date before the business date returns `400 ARRIVAL_IN_PAST`, "The arrival date cannot be in the past".
- **Edits.** On `PATCH`, the same error applies only if `arrivalDate` is changed. An unchanged past date is accepted, so an expired booking can still be edited or cancelled.
- **Dates.** `departureDate` must be after `arrivalDate` (`400 INVALID_DATES`).

### Migration

- **`npm run migrate:bookings`** is a report only:
  - counts by status;
  - rows the old 200 limit left out;
  - bad or reversed dates;
  - duplicates;
  - statuses that don't match the stays (for example, `CHECKED_IN` with no stay, or not checked in although a stay was);
  - unconfirmed guest-app requests whose date has passed.

  It writes `booking-report.csv` and never deletes anything.
- **`-- --apply`** marks `EXPIRED` now what the server would otherwise mark on the next read.

## Bills in customer stay history (phase 8)

### What caused the gap

- **Total too low after credit.** `GET /customers/:id` counted the "Moved to customer credit" line (negative) as a charge. A stay checked out on credit therefore showed a total lowered by the credit amount.
- **Older days' food missing.** `GET /kots?stayId=` for a stay no longer in house returned only the open day's KOTs to non-admins, so earlier days' food was missing.
- **Laundry hidden.** `GET /laundry/orders?stayId=` returned no orders of a checked-out stay to non-admins.

Room-billed food, charged services and delivered room laundry were always on the folio (the stay bill) exactly once.

### `GET /stays/:id/summary`: new fields (in-house and checked-out stays, every day)

- **`foodOrders`:** rows as in `GET /kots`. Cancelled and pay-now orders are listed too, but are not in `bill.food`.
- **`laundryOrders`:** rows as in `GET /laundry/orders`.
- **`serviceRequests`:** rows as in `GET /service-requests`. These rows now also have:
  - `price`: what the request was charged, `null` until charged;
  - `billTo`: `ROOM` or `PAY_NOW`;
  - `stayStatus`.
- **`bill`:** `{ room, food, services, laundry, tax, discount, total }`, as `"0.00"` strings, built from the folio:
  - `food`: room-billed KOTs not cancelled;
  - `services`: charged services on the room;
  - `laundry`: delivered room laundry orders. A laundry request billed as a laundry order is counted once, as laundry.
  - `tax`: GST at the saved rates;
  - `discount`: adjustments that lower the bill. A half day adds to `room`.
  - `total` = room + food + services + laundry + tax − discount. It is the same as `total` in the customer history.

### `GET /customers/:id` → `stays[]`

- **Same calculation:** `total`, `paid` and `balance` now use the same calculation as the summary.
- **New fields:**
  - `credit`: the amount moved to the customer's credit at check-out;
  - `bill`: the parts, as in the summary.
- **Balance** = total − paid − credit.
- **`totalSpent`** is the sum of the bills of the customer's checked-out stays.

`/customers/lookup` returns no stay history, so it is unchanged.

### Lists

- `GET /kots?stayId=` (without `date`) returns every KOT of the stay, from every day, for any role.
- `GET /laundry/orders?stayId=` returns every order of the stay, in house or checked out.

### Old data

`npm run migrate:stay-bills` is a report only. It writes `stay-bills-report.csv`, listing:

- stays whose history total was low because of credit;
- bills that differ from the check-out total;
- balances left after check-out;
- room-service KOTs saved with only a room label and no stay;
- delivered room laundry with no folio line;
- cancelled KOTs still billed;
- customers whose stored `totalSpent` differs.

Each row has the difference and a proposed fix. Nothing is changed.

### Invoice numbers: only on print or check-out

- **Read-only GETs.** Every GET only reads `invoiceNo` (null until given): `/stays/:id/summary`, `/stays/:id`, `/stays/:id/bill`, `/rooms`, `/customers/:id` and the rest. None of them gives a number; a test checks the counter doesn't move.
- **Where numbers are given:**
  - `POST /stays/:id/invoice-number`: call it **only when staff press print**, never on opening a screen;
  - `POST /stays/:id/checkout`.
- **Tracking.** Each number given now records `invoiceNoAt` and `invoiceNoSource` (`PRINT` or `CHECKOUT`), plus an `INVOICE_NUMBER` audit entry with the user.
- **Report.** `npm run migrate:invoice-numbers` lists, in `invoice-numbers-report.csv`:
  - numbered stays that were neither printed (no `POST /stays/:id/bill-prints`) nor checked out;
  - any number no stay holds.

  Nothing is changed.

## Pre-bookings do not lock rooms (phase 9)

A booking's `roomId` is only a note ("tentatively this room").

- `POST /bookings` and `PATCH /bookings/:id`: two bookings may name the same room on the same or overlapping dates. Still checked: the room exists (404), suits the room type and guest count, is not out of order or under maintenance on the arrival date, and has no guest in house past the arrival date (409 `ROOM_NOT_AVAILABLE`).
- `POST /stays`: any guest can be checked into a room a booking names, for today or any date. The old 409 "held for a booking arriving today" is gone. Shifting into such a room also works.
- Check-in with `bookingId` into a different room: the booking becomes `CHECKED_IN`; its `roomId`/`roomNumber` stay as noted. Rooms actually used are in the new `checkedInRoomIds` / `checkedInRoomNumbers` on `GET /bookings` rows. Without `roomId`, check-in still uses the booking's noted room.
- Room status: the backend no longer sets `PREBOOKED`. `GET /rooms` and `GET /rooms/available` never return it; a room with no stay is `VACANT` (or `DIRTY`, `OOO`, `MAINTENANCE`). `prebooking` on `GET /rooms` still shows the next booking naming the room, as information.
- `GET /rooms/available` and room-type `availableRooms` no longer subtract rooms named on bookings; only in-house stays, out of order and maintenance.
- Bookings never checked in still become `EXPIRED` (phase 7).

## Stay invoice for downloads and manual bills (phase 10)

- `GET /stays/:id/invoice` (desk roles): read only, never assigns a number; `invoiceNo` is `""` until `POST /stays/:id/invoice-number` or check-out gives one. Works for running, checked-out and voided stays. Built from stored data only (room segments, KOT items and folio lines as saved), so later tariff or menu changes don't change it. After an early check-out the room line shows the billed nights.
  - Shape as in the phase 10 prompt: `invoiceNo, roomNumber, roomType, persons, guest {name, phone, address, gstin}, checkInDate, checkInTime, checkOutDate, checkOutTime, sections[{key: stay|food|other, gstRate, lines[{description, qty, rate, amount}]}]`. Sections with no lines are left out. Amounts are numbers, before GST.
  - Extra fields: `stayId`, `status`, `nights`, and `total` (the final bill total) to check against.
  - **A line may carry its own `gstRate`**; when present, use it instead of the section's. Discounts have `gstRate: 0`: GST is charged on the charges before the discount, as on the check-out bill. Without honouring this, a stay with a discount would come out higher by the GST on the discount. Older stays whose charges had GST inside show each charge at its value before GST, with its own rate.
  - Food lines read `Item (HH:MM)` (order time); cancelled orders are left out. Laundry and priced requests are in `other`, once.
  - Add up: per section, group lines by rate, GST = round(base × rate / 100, 2), split in half for CGST/SGST. That equals `total`.
- `POST /stays/:id/bill-prints` stores and returns `invoiceNo` (the stay's number, or null). A print never assigns or changes a number. For a manual bill call `POST /stays/:id/invoice-number` first, as now.
- `GET /entries` and `GET /daybook/register`: every line has `stayId` (string or null). Stay lines (advance, part payment, check-out, refund, laundry or service charged to the room) carry it; manual entries and expenses are null. Room-service orders paid on delivery are restaurant sales, not stay payments, so they stay null.

## Invoice number only at check-out (phase 11)

- `POST /stays/:id/checkout` takes an optional `invoice`: `{ generate, type: GENERATED|MANUAL|NONE, documents: [combined|stay|food|other|separate], sections: [{ key, gstRate, lines: [{ description, qty, rate, amount, gstRate? }] }] }` (amounts before GST, numbers).
  - `generate: true`: the stay gets the next `MTH-…` number in the check-out transaction. `false`: no number; the counter doesn't move.
  - `type: NONE` with `generate: true` is 400 `INVOICE_INVALID`.
  - A number the stay got earlier from the old print button is cancelled at this check-out (kept in `cancelledInvoiceNos` with who and when, never reused). The stay then gets a new one only with `generate: true`.
  - Without `invoice` (older apps): as before, a number printed earlier is kept, else the next one is given.
  - `type`, `documents` and `sections` are only a record of the printed bill (collection `issued_bills`, with the server's own figures and the difference). They never change the folio, payments, register, reports or credit.
  - Response: `invoiceNo` at the top level and on `stay` (null when none).
  - A second check-out of the same stay: 409 `STAY_NOT_IN_HOUSE` ("This stay has already checked out"), or the first result when the same `Idempotency-Key` is sent. No second number either way.
- `GET /rooms` (and every stay view) returns `invoiceNo: null` while a stay is checked in.
- `GET /stays/:id/invoice`: for a checked-out stay with a `GENERATED` or `MANUAL` bill, `sections` are the stored ones (a manual bill downloads as issued), with `billType` and `documents`; `total` is still the real bill total. `NONE` and older stays: the actual figures as before; `billType: null`.
- `POST /stays/:id/invoice-number` no longer gives a number: it returns a checked-out stay's number, else `null`. `POST /stays/:id/bill-prints` still records a print (audit only). Both are kept for older apps and can be removed once none call them.
- The manual-bills report (`GET /reports/manual-bills`) lists manual bills chosen at check-out as well as older printed ones.

## Bill history (phase 12)

- `GET /bills?from=YYYY-MM-DD&to=YYYY-MM-DD` (admin, manager, staff): `{ bills: [...] }`, every bill issued in the range (business date of the check-out, both ends included), newest first, no paging. Read only.
  - Each bill: `stayId, invoiceNo ("" for a food slip), issuedDate, issuedTime, type, documents, edited, version, roomNumber, roomType, persons, guest {name, phone, address, gstin}, checkInDate, checkInTime, checkOutDate, checkOutTime, sections` (amounts before GST; a line may have its own `gstRate`, and discount lines have negative amounts, as in phase 10).
  - `type: NONE` check-outs are left out. Check-outs from before phase 11 (or from the older app) with a number show as `GENERATED` / `["combined"]` from the stay's figures.
  - Always the latest saved version. `to` before `from` is 400 `INVALID_RANGE`.
- `PUT /bills/:stayId` (admin, manager; staff get 403): body `{ guest, persons, checkInDate, checkInTime, checkOutDate, checkOutTime, documents, sections }`. Response: the bill as in `GET /bills`.
  - Saved as a new version with who and when; the bill as first issued is kept; `edited` is true from the first save. The invoice number never changes (`invoiceNo` in the body is 400), and the counter never moves.
  - Only the bill record changes: not the stay, folio, payments, day book, reports, customer or credit.
  - 400: `BILL_EMPTY` (no lines), `BILL_SECTION_REPEATED`, `CHECKOUT_BEFORE_CHECKIN`, `VALIDATION_ERROR` (empty description, negative qty or GST rate, a GSTIN that isn't empty or 15 characters). Discount lines may have a negative rate and amount. 404: no bill for the stay (none issued, `NONE`, or not checked out).
- `GET /stays/:id/invoice` returns the latest saved version too (header and sections), with `edited`.

# ตรงกมล ซัก-อบ-รีด — v2 (ร้านเดียว, LIFF + LINE OA)

## Run order (Supabase SQL editor)
1. `01_schema.sql` tables, enums, row level security
2. `02_functions.sql` booking, queue, roles, LINE notification queue, payment function
3. `03_seed.sql` shop, 6 machines (2 x 27 kg, 4 x 17 kg), 12 prices. **Durations in the seed are placeholders.**
4. `04_outbox_worker.sql` retry keys + `claim_outbox()` for the LINE sender
5. `05_realtime.sql` live updates of `orders` / `order_status_history` for the apps
6. `06_storage_gps.sql` private `order-photos` bucket + policies, and rider location sharing (`rider_report_location`, `get_rider_position`)

## Roles
Everyone who signs in starts as `customer`. Promote people in the SQL editor:
`update profiles set role = 'owner' where id = '<auth user uuid>';` (also `staff`, `rider`).

## What the apps call (never write tables directly)
| Who | Function | Purpose |
|---|---|---|
| customer | `get_machine_board()` | live machine states (free / reserved / running / maint) and minutes until free |
| customer | `create_booking(service, capacity, tier, machine, est_kg, address)` | book a machine; computes price/time on the server; queues behind earlier bookings |
| customer | `cancel_order(id)` | only while waiting for a rider |
| rider | `rider_job_list()`, `rider_accept_job(id)` | open jobs and own jobs; first rider to accept wins |
| rider / staff | `advance_order(id)` | next step, checked by role (rider: pickup/delivery steps, staff: machine steps, owner: all) |
| staff | `staff_start_walkin(machine, minutes)`, `staff_end_walkin(id)` | register self-service customers so the board stays true |
| owner | `owner_set_machine_active`, `owner_update_price` | take a machine out of service; change price/run time (new bookings only) |
| payment webhook (service role) | `mark_order_paid(order, ref, amount)` | closes the order when the amount matches |

## Notifications
A trigger writes `notification_outbox` rows (5 key customer moments + a "new job" row per rider). `supabase/functions/send-line-notifications` claims unsent rows (`claim_outbox`, 2-minute lease, max 5 attempts), pushes them with the LINE Messaging API using a per-row `X-Line-Retry-Key`, and sets `sent_at`. 409 counts as sent, 400 is a permanent failure, 429/401/403 stop the batch, 5xx/network errors are retried.

## Customer app (LIFF)
`liff/customer/index.html` is one static file (host it on any HTTPS static host and set it as the LIFF endpoint URL). It signs in with LINE, shows the live machine board, takes a booking in 4 steps (service → size → duration/price → machine) plus an address, lists orders with status and timeline, and lets the customer cancel while waiting for a rider. Fill in `CONFIG` at the top (anon key only). While `CONFIG` still has the `YOUR-...` placeholders, or with `?mock=1`, it runs on in-browser demo data with a yellow banner, so you can click through it before any setup. The order card is illustrated like the prototype: the shop cover at the top (drawn in code, with the shop name from the settings and a live count of free machines), a banner with an icon and a plain sentence for each stage, a street map while the rider or the laundry is travelling (calling riders, rider on the way, laundry going to the shop, delivery, delivered), and, while the machine runs, the stages (wash / dry / fold) with a progress bar and the time left, counted from the server time at which staff pressed start. The map is a drawn schematic, not a real map: the rider's real GPS position is projected onto the shop-to-home line to place the marker, so it shows progress, not exact streets. The customer app also shows the rider's last known position (with age and a Google Maps link) while the rider is on the road for the order, and the PromptPay QR when the order is delivered. Not included: a live map, editing or deleting addresses.

7. `07_owner_staff_tools.sql` owner functions (roles, 14-day summary, attention list, shop settings) and the staff walk-in list

## Rider app (LIFF)
`liff/rider/index.html` (same hosting and `CONFIG` as the customer app; give it its own LIFF app or its own path). Riders see open jobs and their own jobs, accept (first one wins), tap the next step (ออกไปรับผ้า → รับผ้าแล้ว → ออกไปส่งผ้า → ส่งถึงลูกค้าแล้ว), photograph the laundry at pickup/delivery (resized in the browser, stored in the private bucket as `<order id>/<stage>-<time>.jpg`, then recorded in `order_photos`), call the customer, open Google Maps navigation, and optionally share their location. Location is accepted only while the rider has an active job, at most every 5 s, and the customer can read it only for their own order and only while the rider is on the road for it (`get_rider_position`). Shop-side steps (load machine, start, finish) are done by staff and are not in this app. Same demo mode as the customer app. Turn on `shop_settings.require_photos` to make photos mandatory.

## Staff app (LIFF)
`liff/staff/index.html`: the in-shop task list (fabric arrived → load and start the machine → machine finished), the machine board with which orders sit on each machine, walk-in customers (start/stop so the booking system stays truthful), and all orders. Owners can use it too. If a machine is still busy with an earlier order the database refuses to load the next one and the app says why.

## Owner app (LIFF)
`liff/owner/index.html`: today's orders/completed/money received and a 7-day total, a 14-day table, warnings (messages that failed to send, money received but order not closed, delivered orders unpaid for 24 h), machines on/off, prices and run times (new bookings only), people and roles, shop settings (name, address, coordinates, delivery fee, photo rule, order limit). Roles can be changed for others but not for yourself.

## Payments (Stripe PromptPay)
`supabase/functions/create-payment` charges the amount stored in the order (never one sent by the app), reuses a still-valid QR, uses an idempotency key per attempt, and returns the QR; `supabase/functions/stripe-webhook` checks Stripe's signature (5-minute tolerance), then calls `mark_order_paid`. The customer app shows the QR in a dialog (only https URLs are rendered) and closes it itself when the order becomes completed. Set `PAYMENT_FUNCTION_URL` in the customer app's `CONFIG`. Secrets: `STRIPE_SECRET_KEY`, `PAYMENT_EMAIL` (a shop receipt address used for every charge), `STRIPE_WEBHOOK_SECRET`. Not verified: whether Stripe requires a payer email for PromptPay and whether your Stripe account can accept PromptPay; test in Stripe test mode first. Refunds and receipts are not built.

## LINE login
`supabase/functions/line-login` verifies the LIFF ID token with LINE, finds or creates the Supabase user and returns a one-time `token_hash`; `liff/auth.js` exchanges it for a session with `supabase.auth.verifyOtp`. Setup guide (Thai): `LINE_SETUP.md`.

## Assumptions to confirm
- Run times 60/90/120 min (wash+dry) and 30/45/60 min (dry only) are guesses.
- Ride time = straight-line km x 1.25 x 5 min/km, minimum 6 min per leg (`shop_settings`).
- Handling: 2 min to load, 10 min to fold/check after the cycle.
- Max 3 active orders per customer (stops one person hoarding machines).
- Delivery fee 40 THB flat.

## Tests
Run everything with `bash tests/run_all.sh` (needs PostgreSQL 16, the PostgREST binary, node with jsdom and supabase-js, python with psycopg2; paths are set at the top of the script). Last run: all suites passed.
- **Real stack (`tests/realstack`, 9 checks):** the four real pages run in jsdom with the real `supabase-js` against a real PostgREST and PostgreSQL. It plays a whole shop day (customer books → rider accepts and picks up → staff load, run and finish the machine, register a walk-in → rider delivers → payment function closes the order → owner reads the day, edits a price, changes a role and settings) and then probes the API as an intruder (other people's orders, patching an order, reading the outbox, escalating a role). This is the closest check to Supabase that can be done without an account. It does NOT cover GoTrue (login sessions), Storage, Realtime, the Edge Function runtime, LINE or Stripe; login and realtime are stood in for.
- SQL: `tests/e2e.py` (72 checks) and `tests/outbox.py` (12 checks) against a local PostgreSQL with `tests/setup_stub.sql` standing in for Supabase auth.
- SQL: `tests/rider_gps.py` (29 checks: location privacy and photo storage policies).
- Rider app: `tests/liff-rider.test.mjs` (12 checks, demo mode and real mode with fake LIFF/Supabase/storage/geolocation) writes `/tmp/contract_rider.json`, also checked by `tests/contract.py`.
- SQL: `tests/owner_tools.py` (29 checks: roles, summary, attention list, settings, walk-in list).
- Payments: `tests/payments.test.mjs` (9 checks with Stripe and Supabase mocked).
- Staff app: `tests/liff-staff.test.mjs` (8 checks); owner app: `tests/liff-owner.test.mjs` (8 checks); both write contract files that `tests/contract.py` checks.
- Customer app: `tests/liff-customer.test.mjs` (16 checks with jsdom: demo mode journey, real mode with fake LIFF/Supabase) writes `/tmp/contract.json`; then `python3 tests/contract.py` checks every function name, parameter, table and column the app uses against the real schema. Run the JS test from a folder where `npm i jsdom` was done.
- Functions: bundle the handlers with esbuild into `/tmp/fnbuild` (`line-login.mjs`, `send-line-notifications.mjs`, `auth.mjs` from `liff/auth.js`) then `node --test tests/functions.test.mjs` (19 checks, LINE and Supabase mocked).

The SQL suite `tests/e2e.py` runs 72 checks against a local PostgreSQL with a small stand-in for Supabase auth (`tests/setup_stub.sql`). It covers prices, validation, queueing and the double-booking constraint, locking under concurrency, role rules, row level security, notifications and payments. It does not test the LINE login, Edge Functions or any app.

## Not built yet
The rider map on the customer app is OpenStreetMap (Leaflet, pinned with an integrity hash; it falls back to the drawn schematic if the library or tiles cannot load), but the map has not been seen on a real phone and the public OSM tile server is meant for light use (https://operations.osmfoundation.org/policies/tiles/), so switch to a tile provider before heavy traffic. The rider follows the street route from OSRM (`router.project-osrm.org`, a demo server for light use; change `ROUTE_URL` in `liff/customer/index.html` for production) and falls back to a straight line if routing is unavailable; it has not been tried against the live OSRM service. Not built yet: refunds, receipts, editing/deleting addresses, editing/deleting addresses. The Edge Functions (LINE login, notification sender, payments) have only been tested against mocks. The apps' database calls have been run against a real PostgREST and PostgreSQL (see `tests/realstack`), but never against real Supabase, LINE or Stripe, and neither app has been looked at on a real phone screen. Camera capture, photo upload to Storage and background-limited location sharing are unproven on real devices.

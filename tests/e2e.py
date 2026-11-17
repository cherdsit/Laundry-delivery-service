"""End-to-end SQL tests for the v2 schema: pricing, queueing, locking, roles, RLS, notifications, payments."""
import psycopg2, threading, time, datetime as dt, math, sys, uuid
DSN = dict(dbname="laundry_v2", user="postgres", host="/var/run/postgresql")
UTC = dt.timezone.utc
def conn(auto=True):
    c = psycopg2.connect(**DSN); c.autocommit = auto; return c
def as_(cur, uid=None, role="authenticated"):
    cur.execute("reset role"); cur.execute(f"set role {role}")
    cur.execute("select set_config('request.jwt.claim.sub', %s, false)", (str(uid) if uid else "",))
def su(cur): cur.execute("reset role"); cur.execute("select set_config('request.jwt.claim.sub','',false)")
results = []
def check(name, ok, detail=""):
    results.append(ok); print(("PASS " if ok else "FAIL ") + name + (f" -> {detail}" if detail != "" else ""))
def raises(name, cur, sql, args=None, contains=None):
    try:
        cur.execute(sql, args)
        try: cur.fetchall()
        except psycopg2.ProgrammingError: pass
        check(name, False, "no error")
    except psycopg2.Error as e:
        msg = str(e).strip().splitlines()[0]
        check(name, contains is None or contains.lower() in msg.lower(), msg)
def q(cur, sql, args=None):
    cur.execute(sql, args)
    try: return cur.fetchall()
    except psycopg2.ProgrammingError: return None

main = conn(); cur = main.cursor()
def mkuser(name, role="customer", line=None):
    su(cur)
    meta = '{"display_name": "%s"%s}' % (name, (', "line_user_id": "%s"' % line) if line else "")
    uid = q(cur, "insert into auth.users (email, raw_user_meta_data) values (%s, %s::jsonb) returning id", (name + "@t.dev", meta))[0][0]
    if role != "customer": cur.execute("update profiles set role=%s where id=%s", (role, uid))
    return uid
def mkaddr(uid, lat=13.7383, lng=100.5018):
    as_(cur, uid); r = q(cur, "insert into addresses (customer_id,label,address_text,lat,lng) values (%s,'home','บ้านทดสอบ',%s,%s) returning id", (uid, lat, lng))[0][0]; su(cur); return r
def book(uid, service, cap, tier, machine, kg, addr, c=None):
    c = c or cur; as_(c, uid)
    return q(c, "select * from create_booking(%s::service_kind,%s::smallint,%s::smallint,%s::smallint,%s::numeric,%s::bigint)", (service, cap, tier, machine, kg, addr))[0]
def status(oid): su(cur); return q(cur, "select status from orders where id=%s", (oid,))[0][0]
def step(uid, oid): as_(cur, uid); return q(cur, "select advance_order(%s)", (oid,))[0][0]
def mins(a, b): return (a - b).total_seconds() / 60

cust1 = mkuser("cust1", line="Ucust1"); cust2 = mkuser("cust2"); cust3 = mkuser("cust3", line="Ucust3"); cust4 = mkuser("cust4")
rider1 = mkuser("rider1", "rider", "Urider1"); rider2 = mkuser("rider2", "rider"); staff = mkuser("staff", "staff"); owner = mkuser("owner", "owner")
a1, a2, a3, a4 = mkaddr(cust1), mkaddr(cust2), mkaddr(cust3), mkaddr(cust4)

# ---------- 1. seed, profiles, prices ------------------------------------
su(cur)
check("profiles created by trigger with LINE id and default role customer", q(cur, "select role::text, line_user_id from profiles where id=%s", (cust1,))[0] == ("customer", "Ucust1"))
expect = {("washdry",27,1):(60,12000),("washdry",27,2):(90,14000),("washdry",27,3):(120,16000),("washdry",17,1):(60,10000),("washdry",17,2):(90,12000),("washdry",17,3):(120,14000),
          ("dry",27,1):(30,3000),("dry",27,2):(45,5000),("dry",27,3):(60,7000),("dry",17,1):(30,2000),("dry",17,2):(45,4000),("dry",17,3):(60,6000)}
rows = {(s, c, t): (d, p) for s, c, t, d, p in q(cur, "select service::text,capacity_kg,tier,duration_min,price_satang from service_prices")}
check("12 price rows match the shop's price list", rows == expect)
check("6 machines: 2 x 27 kg and 4 x 17 kg", q(cur, "select capacity_kg, count(*) from machines group by 1 order by 1") == [(17, 4), (27, 2)])

# ---------- 2. price/duration snapshot for every option -------------------
bad = []
for (svc, cap, tier), (dur, price) in expect.items():
    m = 1 if cap == 27 else 3
    oid, s_, e_, w_ = book(cust1, svc, cap, tier, m, 5, a1)
    su(cur); o = q(cur, "select duration_min, price_satang, delivery_fee_satang, total_satang from orders where id=%s", (oid,))[0]
    if o != (dur, price, 4000, price + 4000): bad.append((svc, cap, tier, o))
    as_(cur, cust1); cur.execute("select cancel_order(%s)", (oid,))
check("all 12 options book with the right price, duration, fee 40 THB and total", not bad, bad[:2])

# ---------- 3. validation -------------------------------------------------
as_(cur, cust1)
SQL = "select * from create_booking(%s::service_kind,%s::smallint,%s::smallint,%s::smallint,%s::numeric,%s::bigint)"
raises("wrong machine size is rejected", cur, SQL, ("washdry", 27, 1, 3, 5, a1), "size mismatch")
raises("load above machine capacity is rejected", cur, SQL, ("washdry", 17, 1, 3, 17.5, a1), "capacity")
raises("zero weight is rejected", cur, SQL, ("washdry", 17, 1, 3, 0, a1), "invalid weight")
raises("unknown tier is rejected", cur, SQL, ("washdry", 17, 4, 3, 5, a1), "unknown service")
raises("someone else's address is rejected", cur, SQL, ("washdry", 17, 1, 3, 5, a2), "address")
as_(cur, rider1); raises("a rider cannot book", cur, SQL, ("washdry", 17, 1, 3, 5, a1), "customers only")
as_(cur, owner); cur.execute("select owner_set_machine_active(6::smallint, false)")
as_(cur, cust1); raises("inactive machine cannot be booked", cur, SQL, ("washdry", 17, 1, 6, 5, a1), "unavailable")

# ---------- 4. timing and queue -------------------------------------------
def hav(a1_, o1, a2_, o2):
    r = math.radians; h = math.sin(r(a2_ - a1_) / 2) ** 2 + math.cos(r(a1_)) * math.cos(r(a2_)) * math.sin(r(o2 - o1) / 2) ** 2
    return 2 * 6371 * math.asin(math.sqrt(h))
leg = max(6, round(hav(13.7563, 100.5018, 13.7383, 100.5018) * 1.25 * 5)); arrive = 4 + 2 * leg
t0 = dt.datetime.now(UTC)
b1 = book(cust1, "washdry", 17, 2, 3, 8, a1)      # machine 3, 90 min run
check(f"free machine: window starts when the laundry arrives (~{arrive} min, leg {leg})", abs(mins(b1[1], t0) - arrive) < 1 and b1[3] == 0, round(mins(b1[1], t0), 2))
check("window length = load 2 + run 90 + fold 10 minutes", abs(mins(b1[2], b1[1]) - 102) < 0.01, mins(b1[2], b1[1]))
b2 = book(cust2, "washdry", 17, 1, 3, 6, a2)      # same machine -> queued behind b1
check("second booking on the same machine starts exactly when the first ends", b2[1] == b1[2], f"{b2[1]} vs {b1[2]}")
check("queue wait is reported in minutes", b2[3] == math.ceil(mins(b1[2], t0 + dt.timedelta(minutes=arrive))) or abs(b2[3] - 102) <= 1, b2[3])
su(cur); raises("database itself refuses overlapping bookings (exclusion constraint)", cur, "insert into machine_bookings (machine_id,kind,during) values (3,'walkin',tstzrange(now()+interval '35 minutes', now()+interval '50 minutes'))", None, "no_double_booking")

# ---------- 5. walk-ins ----------------------------------------------------
as_(cur, staff); wid = q(cur, "select staff_start_walkin(4::smallint, 40)")[0][0]
t1 = dt.datetime.now(UTC); b3 = book(cust3, "dry", 17, 1, 4, 5, a3)
check("a walk-in blocks the machine: next booking starts after it ends (~40 min)", abs(mins(b3[1], t1) - 40) < 1 and 8 <= b3[3] <= 11, (round(mins(b3[1], t1), 1), b3[3]))
as_(cur, staff); raises("walk-in that collides with a reservation is refused", cur, "select staff_start_walkin(3::smallint, 40)", None, "reserved or in use")
as_(cur, cust1); raises("customers cannot register walk-ins", cur, "select staff_start_walkin(1::smallint, 30)", None, "staff only")

# ---------- 6. machine board -----------------------------------------------
as_(cur, cust1); board = {r[0]: r for r in q(cur, "select * from get_machine_board()")}
check("board: machine 3 reserved and mine for cust1", board[3][3] == "reserved" and board[3][5] is True and board[3][4] >= 100, board[3])
check("board: machine 4 running (walk-in), not mine", board[4][3] == "running" and board[4][5] is False, board[4])
check("board: machine 6 out of service, machines 1/2/5 free", board[6][3] == "maint" and all(board[i][3] == "free" for i in (1, 2, 5)), [board[i][3] for i in range(1, 7)])
as_(cur, None, "anon"); raises("anonymous users cannot read the board", cur, "select * from get_machine_board()", None, "permission denied")

# ---------- 7. concurrency: bookings on one machine are serialised ---------
as_(cur, cust2); cur.execute("select cancel_order(%s)", (b2[0],)); as_(cur, cust1); cur.execute("select cancel_order(%s)", (b1[0],))
as_(cur, cust3); cur.execute("select cancel_order(%s)", (b3[0],)); as_(cur, staff); cur.execute("select staff_end_walkin(%s)", (wid,))
cA = conn(False); curA = cA.cursor(); as_(curA, cust1)
resA = q(curA, SQL, ("washdry", 17, 1, 5, 5, a1))[0]              # holds the machine-5 row lock until commit
out = {}
def worker():
    c = conn(); cc = c.cursor(); as_(cc, cust2); out["b"] = q(cc, SQL, ("washdry", 17, 1, 5, 5, a2))[0]; c.close()
th = threading.Thread(target=worker); th.start(); time.sleep(0.6)
check("second booking waits while the first transaction holds the machine", th.is_alive() and "b" not in out)
cA.commit(); th.join(5)
check("after commit the second booking is queued right behind the first (no overlap)", out.get("b") and out["b"][1] == resA[2], (resA[2], out.get("b") and out["b"][1]))
as_(cur, cust1); cur.execute("select cancel_order(%s)", (resA[0],)); as_(cur, cust2); cur.execute("select cancel_order(%s)", (out["b"][0],))
cA.close()

# ---------- 8. active order limit & cancel frees the slot ------------------
ids = [book(cust4, "dry", 27, 1, 1, 5, a4)[0] for _ in range(3)]
raises("a 4th active order is refused", cur, SQL, ("dry", 27, 1, 2, 5, a4), "too many active orders")
for i in ids: as_(cur, cust4); cur.execute("select cancel_order(%s)", (i,))
t2 = dt.datetime.now(UTC); r = book(cust4, "dry", 27, 1, 1, 5, a4)
check("after cancelling, the machine is free again at arrival time", abs(mins(r[1], t2) - arrive) < 1 and r[3] == 0)
as_(cur, cust4); cur.execute("select cancel_order(%s)", (r[0],))

# ---------- 9. full order flow, roles, race, notifications -----------------
su(cur); cur.execute("delete from notification_outbox")
O, s_, e_, w_ = book(cust1, "washdry", 27, 1, 1, 12, a1)
su(cur); check("order total = 120 + 40 = 160 THB", q(cur, "select total_satang from orders where id=%s", (O,))[0][0] == 16000)
as_(cur, rider1); jobs = q(cur, "select order_id, status::text, customer_name, address_text from rider_job_list()")
check("rider sees the open job with customer name and address", any(j[0] == O and j[1] == "booked" and j[2] == "cust1" and j[3] == "บ้านทดสอบ" for j in jobs))
as_(cur, cust1); raises("customer cannot list rider jobs", cur, "select * from rider_job_list()", None, "riders only")
cB = conn(False); curB = cB.cursor(); as_(curB, rider1); curB.execute("select rider_accept_job(%s)", (O,))   # rider1 holds the order lock
res = {}
def w2():
    c = conn(); cc = c.cursor(); as_(cc, rider2)
    try: cc.execute("select rider_accept_job(%s)", (O,)); res["r"] = "accepted"
    except psycopg2.Error as e: res["r"] = str(e).splitlines()[0]
    c.close()
t = threading.Thread(target=w2); t.start(); time.sleep(0.5); cB.commit(); t.join(5); cB.close()
check("two riders race for one job: the second is refused", "already taken" in res.get("r", ""), res.get("r"))
su(cur); check("job belongs to rider1 and is driver_assigned", q(cur, "select rider_id, status::text from orders where id=%s", (O,))[0] == (rider1, "driver_assigned"))
as_(cur, rider2); check("rider2 can no longer see that order", q(cur, "select count(*) from orders where id=%s", (O,))[0][0] == 0)
raises("rider2 cannot advance someone else's job", cur, "select advance_order(%s)", (O,), "not your job")
as_(cur, cust1); raises("customer cannot cancel after a rider accepted", cur, "select cancel_order(%s)", (O,), "waiting for a rider")
check("rider1: driver_assigned → picking_up → picked_up", [step(rider1, O), step(rider1, O)] == ["picking_up", "picked_up"])
raises("rider cannot do the staff step (load machine)", cur if as_(cur, rider1) is None else cur, "select advance_order(%s)", (O,), "not allowed for role")
check("staff: picked_up → loading → washing", [step(staff, O), step(staff, O)] == ["loading", "washing"])
as_(cur, cust1); check("board shows machine 1 running and mine", [r for r in q(cur, "select * from get_machine_board()") if r[0] == 1][0][3:6][::2] == ("running", True))
check("staff: washing → ready frees the machine", step(staff, O) == "ready")
su(cur); check("booking is marked done", q(cur, "select status::text from machine_bookings where order_id=%s", (O,))[0][0] == "done")
as_(cur, cust1); check("board shows machine 1 free again", [r for r in q(cur, "select * from get_machine_board()") if r[0] == 1][0][3] == "free")
check("rider1: ready → out_for_delivery → delivered", [step(rider1, O), step(rider1, O)] == ["out_for_delivery", "delivered"])
raises("customer cannot push an order forward", cur if as_(cur, cust1) is None else cur, "select advance_order(%s)", (O,), "cannot advance")
su(cur); cur.execute("set role service_role")
check("webhook with wrong amount flags the order and keeps it delivered", q(cur, "select mark_order_paid(%s,'pi_x',15000)", (O,))[0][0].startswith("needs_review") and status(O) == "delivered")
cur.execute("set role service_role"); check("webhook with the right amount completes it, repeat is harmless", [q(cur, "select mark_order_paid(%s,'pi_ok',16000)", (O,))[0][0], q(cur, "select mark_order_paid(%s,'pi_ok',16000)", (O,))[0][0]] == ["completed", "already_completed"])
as_(cur, cust1); raises("customers cannot call the payment function", cur, "select mark_order_paid(%s,'pi_y',16000)", (O,), "permission denied")
su(cur)
check("history has all 10 statuses in order", [r[0] for r in q(cur, "select status::text from order_status_history where order_id=%s order by id", (O,))] == ["booked","driver_assigned","picking_up","picked_up","loading","washing","ready","out_for_delivery","delivered","completed"])
ob = q(cur, "select recipient_line_id, kind, payload->>'status' from notification_outbox order by id")
check("customer LINE notifications: the 5 key moments only, in order", [r[2] for r in ob if r[1] == "status"] == ["booked", "picked_up", "ready", "out_for_delivery", "delivered"], [r[2] for r in ob if r[1] == "status"])
check("new-job push goes only to riders who have a LINE id", [r[0] for r in ob if r[1] == "new_job"] == ["Urider1"], [r[0] for r in ob if r[1] == "new_job"])
check("delivered message names the amount (160 baht)", "160" in q(cur, "select payload->>'text' from notification_outbox where payload->>'status'='delivered'")[0][0])
NC = book(cust2, "dry", 27, 1, 1, 5, a2)[0]; su(cur)
rows2 = q(cur, "select kind, recipient_line_id from notification_outbox where order_id=%s", (NC,))
check("customer without a LINE id gets no status message (riders are still notified of the job)", rows2 == [("new_job", "Urider1")], rows2)
as_(cur, cust2); cur.execute("select cancel_order(%s)", (NC,))

# ---------- 10. machine still in use blocks loading --------------------------
OA = book(cust3, "dry", 27, 1, 2, 5, a3)[0]; OB = book(cust4, "dry", 27, 1, 2, 5, a4)[0]
for oid in (OA, OB):
    as_(cur, rider1); cur.execute("select rider_accept_job(%s)", (oid,)); step(rider1, oid); step(rider1, oid)
raises("load B while A still holds the machine → refused", cur if as_(cur, staff) is None else cur, "select advance_order(%s)", (OB,), "still in use")
step(staff, OA); step(staff, OA); step(staff, OA)       # A: loading → washing → ready
check("after A is ready, B can be loaded", step(staff, OB) == "loading")

# ---------- 11. photo requirement ---------------------------------------------
su(cur); cur.execute("update shop_settings set require_photos = true")
OP = book(cust1, "dry", 17, 1, 5, 5, a1)[0]
as_(cur, rider1); cur.execute("select rider_accept_job(%s)", (OP,)); step(rider1, OP)
raises("pickup photo is required before 'picked up'", cur if as_(cur, rider1) is None else cur, "select advance_order(%s)", (OP,), "pickup photo required")
as_(cur, cust1); raises("a customer cannot add photos", cur, "insert into order_photos (order_id,stage,storage_path,taken_by) values (%s,'pickup','x.jpg',%s)", (OP, cust1), "row-level security")
as_(cur, rider2); raises("another rider cannot add photos", cur, "insert into order_photos (order_id,stage,storage_path,taken_by) values (%s,'pickup','x.jpg',%s)", (OP, rider2), "row-level security")
as_(cur, rider1); cur.execute("insert into order_photos (order_id,stage,storage_path,taken_by) values (%s,'pickup','p/1.jpg',%s)", (OP, rider1))
check("with the photo the rider can continue", step(rider1, OP) == "picked_up")
for _ in range(3): step(staff, OP)
step(rider1, OP)
raises("delivery photo is required before 'delivered'", cur if as_(cur, rider1) is None else cur, "select advance_order(%s)", (OP,), "delivery photo required")
su(cur); cur.execute("update shop_settings set require_photos = false")

# ---------- 12. row level security -----------------------------------------------
as_(cur, cust2); check("customers see only their own orders", all(r[0] == cust2 for r in q(cur, "select customer_id from orders")) )
check("customers cannot read machine bookings", q(cur, "select count(*) from machine_bookings")[0][0] == 0)
raises("customers cannot read the notification outbox", cur, "select * from notification_outbox", None, "permission denied")
raises("customers cannot insert orders directly", cur, "insert into orders (customer_id,machine_id,address_id,service,capacity_kg,tier,duration_min,est_kg,price_satang,delivery_fee_satang) values (%s,1,%s,'dry',27,1,30,5,1,1)", (cust2, a2), "row-level security")
cur.execute("update orders set status='completed'"); su(cur)
check("direct status updates change nothing", q(cur, "select count(*) from orders where status='completed'")[0][0] == 1)
as_(cur, staff); check("staff see every order", q(cur, "select count(distinct customer_id) from orders")[0][0] >= 3)
as_(cur, cust1); raises("customers cannot grant themselves a role", cur, "update profiles set role='owner' where id=%s", (cust1,), "only be changed by the owner")
cur.execute("update profiles set display_name='ลูกค้า 1' where id=%s", (cust1,)); check("customers can edit their display name", q(cur, "select display_name from profiles where id=%s", (cust1,))[0][0] == "ลูกค้า 1")
check("customers cannot read other profiles", q(cur, "select count(*) from profiles where id <> %s", (cust1,))[0][0] == 0)

# ---------- 13. owner tools --------------------------------------------------------
as_(cur, staff); raises("staff cannot change machines or prices", cur, "select owner_set_machine_active(1::smallint, false)", None, "owner only")
as_(cur, owner); raises("owner cannot disable a machine with active bookings", cur, "select owner_set_machine_active(2::smallint, false)", None, "active bookings")
before = q(cur, "select price_satang from orders where id=%s", (OP,))[0][0]
cur.execute("select owner_update_price('dry'::service_kind, 17::smallint, 1::smallint, 35::smallint, 2500)")
check("price change applies to new bookings only; existing order keeps its snapshot", q(cur, "select price_satang from orders where id=%s", (OP,))[0][0] == before == 2000)
n = book(cust4, "dry", 17, 1, 3, 5, a4); su(cur)
check("new booking uses the new price and duration", q(cur, "select price_satang, duration_min from orders where id=%s", (n[0],))[0] == (2500, 35))

print(f"\n{sum(results)}/{len(results)} passed"); sys.exit(0 if all(results) else 1)

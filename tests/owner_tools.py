"""SQL tests for 07_owner_staff_tools.sql. Needs 01-07 loaded in a fresh database."""
import psycopg2, sys
c = psycopg2.connect(dbname="laundry_v2", user="postgres", host="/var/run/postgresql"); c.autocommit = True; cur = c.cursor(); res = []
def check(n, ok, d=""): res.append(ok); print(("PASS " if ok else "FAIL ") + n + (f" -> {d}" if d != "" else ""))
def q(s, a=None):
    cur.execute(s, a)
    try: return cur.fetchall()
    except psycopg2.ProgrammingError: return None
def as_(uid=None, role="authenticated"): cur.execute("reset role"); cur.execute(f"set role {role}"); cur.execute("select set_config('request.jwt.claim.sub',%s,false)", (str(uid or ""),))
def su(): cur.execute("reset role"); cur.execute("select set_config('request.jwt.claim.sub','',false)")
def raises(n, s, a=None, contains=None):
    try: q(s, a); check(n, False, "no error")
    except psycopg2.Error as e: m = str(e).strip().splitlines()[0]; check(n, contains is None or contains.lower() in m.lower(), m)
def user(name, role="customer", line=None):
    su(); meta = '{"display_name":"%s"%s}' % (name, (',"line_user_id":"%s"' % line) if line else "")
    uid = q("insert into auth.users (email, raw_user_meta_data) values (%s,%s::jsonb) returning id", (name + "@t.dev", meta))[0][0]
    if role != "customer": cur.execute("update profiles set role=%s where id=%s", (role, uid))
    return uid
owner, staff, rider, c1, c2 = user("owner", "owner"), user("staff", "staff"), user("rider", "rider", "Ur"), user("c1", line="Uc1SECRET"), user("c2")
def addr(u): as_(u); a = q("insert into addresses (customer_id,address_text,lat,lng) values (%s,'x',13.7383,100.5018) returning id", (u,))[0][0]; su(); return a
a1, a2 = addr(c1), addr(c2)
def book(u, a, m, svc="dry", cap=17, tier=1):
    as_(u); return q("select new_order_id from create_booking(%s::service_kind,%s::smallint,%s::smallint,%s::smallint,5::numeric,%s::bigint)", (svc, cap, tier, m, a))[0][0]
def step(u, o): as_(u); return q("select advance_order(%s)", (o,))[0][0]
def complete(o, m_total):
    as_(rider); q("select rider_accept_job(%s)", (o,))
    for _ in range(2): step(rider, o)
    for _ in range(3): step(staff, o)
    for _ in range(2): step(rider, o)
    su(); cur.execute("set role service_role"); r = q("select mark_order_paid(%s,%s,%s)", (o, f"pi_{o}", m_total))[0][0]; su(); return r

# ---- roles -------------------------------------------------------------------
as_(owner); q("select owner_set_role(%s,'rider')", (c2,)); su()
check("owner can promote a customer to rider", q("select role::text from profiles where id=%s", (c2,))[0][0] == "rider")
as_(c2); check("the promoted user can now use rider functions", q("select count(*) from rider_job_list()")[0][0] == 0)
as_(owner); q("select owner_set_role(%s,'customer')", (c2,))
raises("owner cannot change their own role (lock-out protection)", "select owner_set_role(%s,'customer')", (owner,), "own role")
raises("unknown user is reported", "select owner_set_role(gen_random_uuid(),'rider')", None, "not found")
as_(staff); raises("staff cannot change roles", "select owner_set_role(%s,'owner')", (c1,), "owner only")
as_(c1); raises("customers cannot change roles", "select owner_set_role(%s,'owner')", (c1,), "owner only")
as_(owner); ppl = q("select display_name, role::text, has_line from owner_list_people()")
check("people list shows roles and whether LINE is linked", ("c1", "customer", True) in ppl and ("rider", "rider", True) in ppl and ("c2", "customer", False) in ppl, ppl[:3])
check("the LINE id itself is never in the list", all("SECRET" not in str(r) for r in q("select * from owner_list_people()")))
as_(staff); raises("staff cannot list people", "select * from owner_list_people()", None, "owner only")

# ---- summary ---------------------------------------------------------------------
O1 = book(c1, a1, 3); O2 = book(c1, a1, 4); O3 = book(c2, a2, 5)
check("order 1 completes and is paid (total 20 + 40 = 60 THB)", complete(O1, 6000) == "completed")
as_(c1); q("select cancel_order(%s)", (O2,))
as_(rider); q("select rider_accept_job(%s)", (O3,))
for _ in range(2): step(rider, O3)
for _ in range(3): step(staff, O3)
for _ in range(2): step(rider, O3)                          # O3 delivered, unpaid
as_(owner); rows = q("select day, orders, completed, cancelled, revenue_satang from owner_summary(7)")
check("summary has 7 days, newest first", len(rows) == 7 and rows[0][0] > rows[-1][0])
check("today: 3 orders, 1 completed, 1 cancelled, revenue 60 THB (only money actually paid)", rows[0][1:] == (3, 1, 1, 6000), rows[0])
check("older days are zero", all(r[1:] == (0, 0, 0, 0) for r in rows[1:]))
check("day count is limited to 1..90", len(q("select * from owner_summary(0)")) == 1 and len(q("select * from owner_summary(500)")) == 90)
as_(staff); raises("staff cannot read the summary", "select * from owner_summary(7)", None, "owner only")

# ---- attention ----------------------------------------------------------------------
as_(owner); check("nothing needs attention yet", q("select stuck_notifications, payments_to_review, long_unpaid from owner_attention()")[0] == (0, 0, 0))
su(); cur.execute("set session_replication_role = replica"); cur.execute("update orders set updated_at = now() - interval '25 hours' where id=%s", (O3,)); cur.execute("set session_replication_role = origin")
cur.execute("insert into payments (order_id, amount_satang, provider_ref, status, paid_at) values (%s, 6000, 'pi_x', 'paid', now())", (O3,))
cur.execute("update notification_outbox set attempts = 5 where id = (select min(id) from notification_outbox)")
as_(owner); check("owner sees 1 stuck notification, 1 paid-but-not-completed order, 1 order unpaid for over 24 h", q("select stuck_notifications, payments_to_review, long_unpaid from owner_attention()")[0] == (1, 1, 1))
su(); cur.execute("insert into payments (order_id, amount_satang, provider_ref, status, paid_at) values (%s, 6000, 'pi_dup', 'paid', now())", (O1,))
as_(owner); check("a duplicate payment on an already completed order is flagged (paid total 120 THB vs order total 60 THB)", q("select payments_to_review from owner_attention()")[0][0] == 2)
su(); cur.execute("delete from payments where provider_ref = 'pi_dup'")
as_(owner); check("a correct single payment on a completed order is not flagged", q("select payments_to_review from owner_attention()")[0][0] == 1)
as_(c1); raises("customers cannot read the attention list", "select * from owner_attention()", None, "owner only")

# ---- settings --------------------------------------------------------------------------
as_(owner)
S = "select owner_update_settings(%s,%s,%s,%s,%s,%s,%s)"
raises("empty name rejected", S, ("  ", "a", 13.7, 100.5, 4000, False, 3), "name")
raises("bad coordinates rejected", S, ("ร้าน", "a", 95, 100.5, 4000, False, 3), "coordinates")
raises("negative fee rejected", S, ("ร้าน", "a", 13.7, 100.5, -1, False, 3), "fee")
raises("order limit out of range rejected", S, ("ร้าน", "a", 13.7, 100.5, 4000, False, 0), "limit")
q(S, ("ตรงกมล ซัก-อบ-รีด", "ที่อยู่ใหม่", 13.8, 100.6, 5000, True, 2)); su()
check("valid settings are saved", q("select name, delivery_fee_satang, require_photos, max_active_orders_per_customer from shop_settings")[0] == ("ตรงกมล ซัก-อบ-รีด", 5000, True, 2))
O4 = book(c2, a2, 6, "dry", 17, 1); su(); check("new bookings use the new delivery fee", q("select delivery_fee_satang from orders where id=%s", (O4,))[0][0] == 5000)
as_(staff); raises("staff cannot change settings", S, ("x", "a", 13.7, 100.5, 4000, False, 3), "owner only")

# ---- staff walk-ins list -----------------------------------------------------------------
as_(staff); wid = q("select staff_start_walkin(1::smallint, 30)")[0][0]
w = q("select booking_id, machine_id, ends_at - started_at from staff_walkins()")
check("staff see active walk-ins with machine and length", len(w) == 1 and w[0][0] == wid and w[0][1] == 1 and abs(w[0][2].total_seconds() - 1800) < 1, w)
q("select staff_end_walkin(%s)", (wid,)); check("an ended walk-in disappears from the list", q("select count(*) from staff_walkins()")[0][0] == 0)
as_(c1); raises("customers cannot list walk-ins", "select * from staff_walkins()", None, "staff only")
as_(None, "anon"); raises("anonymous users cannot call owner tools", "select * from owner_summary(7)", None, "permission denied")
print(f"\n{sum(res)}/{len(res)} passed"); sys.exit(0 if all(res) else 1)

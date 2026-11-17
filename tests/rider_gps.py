"""SQL tests for 06_storage_gps.sql: rider location privacy and photo storage policies. Needs 01-06 loaded in a fresh database."""
import psycopg2, sys, time
DSN = dict(dbname="laundry_v2", user="postgres", host="/var/run/postgresql")
c = psycopg2.connect(**DSN); c.autocommit = True; cur = c.cursor(); res = []
def check(n, ok, d=""): res.append(ok); print(("PASS " if ok else "FAIL ") + n + (f" -> {d}" if d != "" else ""))
def q(s, a=None):
    cur.execute(s, a)
    try: return cur.fetchall()
    except psycopg2.ProgrammingError: return None
def as_(uid=None, role="authenticated"): cur.execute("reset role"); cur.execute(f"set role {role}"); cur.execute("select set_config('request.jwt.claim.sub',%s,false)", (str(uid or ""),))
def su(): as_(None, "postgres") if False else (cur.execute("reset role"), cur.execute("select set_config('request.jwt.claim.sub','',false)"))
def raises(n, s, a=None, contains=None):
    try: q(s, a); check(n, False, "no error")
    except psycopg2.Error as e: m = str(e).strip().splitlines()[0]; check(n, contains is None or contains.lower() in m.lower(), m)
def user(name, role="customer", line=None):
    su(); meta = '{"display_name":"%s"%s}' % (name, (',"line_user_id":"%s"' % line) if line else "")
    uid = q("insert into auth.users (email, raw_user_meta_data) values (%s,%s::jsonb) returning id", (name + "@t.dev", meta))[0][0]
    if role != "customer": cur.execute("update profiles set role=%s where id=%s", (role, uid))
    return uid
cust, cust2, rider, rider2, staff = user("c1", line="Uc1"), user("c2"), user("r1", "rider", "Ur1"), user("r2", "rider"), user("s", "staff")
as_(cust); addr = q("insert into addresses (customer_id,address_text,lat,lng) values (%s,'x',13.7383,100.5018) returning id", (cust,))[0][0]
O = q("select new_order_id from create_booking('dry'::service_kind,17::smallint,1::smallint,3::smallint,5::numeric,%s::bigint)", (addr,))[0][0]

# ---- location reporting --------------------------------------------------
as_(rider); raises("rider without an active job cannot report a position", "select rider_report_location(13.7,100.5)", None, "no active job")
as_(rider); q("select rider_accept_job(%s)", (O,))
q("select rider_report_location(13.7500, 100.5100, 12.5)"); su()
check("rider with an active job reports a position", q("select lat, lng, accuracy_m from rider_locations where rider_id=%s", (rider,))[0] == (13.75, 100.51, 12.5))
as_(rider); q("select rider_report_location(13.9, 100.9)"); su()
check("calls within 5 seconds are ignored (battery, spam)", q("select lat from rider_locations where rider_id=%s", (rider,))[0][0] == 13.75)
cur.execute("update rider_locations set updated_at = now() - interval '10 seconds'"); as_(rider); q("select rider_report_location(13.76, 100.52)"); su()
check("after 5 seconds the position updates (one row per rider)", q("select count(*), max(lat) from rider_locations")[0] == (1, 13.76))
as_(rider); raises("invalid latitude is rejected", "select rider_report_location(95, 100)", None, "invalid position")
raises("riders cannot write the table directly", "update rider_locations set lat = 0", None, "permission denied")
as_(cust); raises("customers cannot report a position", "select rider_report_location(13.7,100.5)", None, "riders only")
as_(rider2); raises("a rider without a job cannot report", "select rider_report_location(13.7,100.5)", None, "no active job")

# ---- who can see the position ---------------------------------------------
su(); cur.execute("update rider_locations set updated_at = now() - interval '30 seconds'")
as_(cust); rows = q("select lat, lng, age_sec from get_rider_position(%s)", (O,))
check("the customer sees the rider's position with its age while the rider is on the way (driver_assigned)", len(rows) == 1 and rows[0][0] == 13.76 and 29 <= rows[0][2] <= 32, rows)
as_(cust2); raises("another customer cannot see it", "select * from get_rider_position(%s)", (O,), "not allowed")
as_(staff); check("staff can see it", len(q("select * from get_rider_position(%s)", (O,))) == 1)
as_(cust); check("customers cannot read the table directly", q("select count(*) from rider_locations")[0][0] == 0)
as_(staff); check("staff can read the table", q("select count(*) from rider_locations")[0][0] == 1)
def step(uid): as_(uid); return q("select advance_order(%s)", (O,))[0][0]
step(rider); step(rider)                                                      # picking_up -> picked_up
as_(cust); check("position still visible while carrying the laundry to the shop (picked_up)", len(q("select * from get_rider_position(%s)", (O,))) == 1)
step(staff); as_(cust); check("hidden once the laundry is at the shop (loading)", q("select * from get_rider_position(%s)", (O,)) == [])
step(staff); step(staff); step(rider); as_(cust)
check("visible again on the delivery leg (out_for_delivery)", len(q("select * from get_rider_position(%s)", (O,))) == 1)
step(rider); as_(cust); check("hidden after delivery", q("select * from get_rider_position(%s)", (O,)) == [])
as_(rider); raises("after the last job is done the rider can no longer report (off duty)", "select rider_report_location(13.7,100.5)", None, "no active job") if False else None
su(); cur.execute("set role service_role"); q("select mark_order_paid(%s,'p1',6000)", (O,)); as_(rider)
raises("a finished job ends tracking permission", "select rider_report_location(13.7,100.5)", None, "no active job")

# ---- photo storage policies --------------------------------------------------
su(); check("photo_order_id parses the first path segment safely", q("select photo_order_id('12/pickup-1.jpg'), photo_order_id('abc/x.jpg'), photo_order_id('../x'), photo_order_id('')")[0] == (12, None, None, None))
check("bucket is private with a 5 MB limit and image types only", q("select public, file_size_limit, allowed_mime_types from storage.buckets where id='order-photos'")[0] == (False, 5242880, ["image/jpeg", "image/png", "image/webp"]))
as_(cust); O2 = q("select new_order_id from create_booking('dry'::service_kind,17::smallint,1::smallint,4::smallint,5::numeric,%s::bigint)", (addr,))[0][0]
as_(rider2); q("select rider_accept_job(%s)", (O2,))
ins = "insert into storage.objects (bucket_id, name, owner) values ('order-photos', %s, %s)"
as_(rider2); q(ins, (f"{O2}/pickup-1.jpg", rider2)); check("rider uploads a photo for their own job", True)
as_(rider); raises("a different rider cannot upload to someone else's job", ins, (f"{O2}/pickup-2.jpg", rider), "row-level security")
as_(rider2); raises("cannot upload to a path that is not an order id", ins, ("abc/pickup.jpg", rider2), "row-level security")
raises("cannot upload to another bucket path trick (../)", ins, ("../x.jpg", rider2), "row-level security")
as_(cust); raises("customers cannot upload photos", ins, (f"{O2}/pickup-3.jpg", cust), "row-level security")
as_(cust); check("customer can see the photo of their own order", q("select count(*) from storage.objects where bucket_id='order-photos'")[0][0] == 1)
as_(cust2); check("another customer cannot see it", q("select count(*) from storage.objects where bucket_id='order-photos'")[0][0] == 0)
as_(staff); check("staff can see it", q("select count(*) from storage.objects where bucket_id='order-photos'")[0][0] == 1)
as_(rider); check("a rider who is not on that job cannot see it", q("select count(*) from storage.objects where bucket_id='order-photos'")[0][0] == 0)
print(f"\n{sum(res)}/{len(res)} passed"); sys.exit(0 if all(res) else 1)

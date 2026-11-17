"""Checks that what the customer app sends (names of functions, parameters, tables, columns) really exists in the database.
Run after the JS test wrote /tmp/contract.json:  python3 tests/contract.py"""
import json, os, re, sys, psycopg2
c = psycopg2.connect(dbname="laundry_v2", user="postgres", host="/var/run/postgresql"); cur = c.cursor()
ok = True
FILES = [f for f in ("/tmp/contract.json", "/tmp/contract_rider.json", "/tmp/contract_staff.json", "/tmp/contract_owner.json") if os.path.exists(f)]
print("contract files:", [os.path.basename(f) for f in FILES])
def report(name, good, detail=""):
    global ok; ok &= good; print(("PASS " if good else "FAIL ") + name + (f" -> {detail}" if detail else ""))
def cols(t): cur.execute("select column_name from information_schema.columns where table_schema='public' and table_name=%s", (t,)); return {r[0] for r in cur.fetchall()}
for fpath in FILES:
    d = json.load(open(fpath)); print("--", fpath)
    for fn, keys in d["rpc"]:
        cur.execute("select proargnames, proargmodes from pg_proc where proname=%s and pronamespace='public'::regnamespace", (fn,)); rows = cur.fetchall()
        # input parameters only: functions that return TABLE(...) also list their output columns in proargnames
        names = ({n for n, m in zip(rows[0][0] or [], rows[0][1] or ["i"] * len(rows[0][0] or [])) if m in ("i", "b", "v")}) if rows else None
        report(f"rpc {fn}: function exists and every parameter name the app sends is real", names is not None and set(keys) <= names, f"app sends {sorted(keys)}; database has {sorted(names) if names else None}")
        if fn == "create_booking": report("create_booking: the app supplies every parameter", set(keys) == names, sorted(names))
    for t, sel in d["from"]:
        if not sel: continue
        flat = re.sub(r"\w+\([^)]*\)", "", sel)                       # ignore embedded joins like machines(name)
        want = {x.strip() for x in flat.split(",") if x.strip()}; have = cols(t)
        report(f"table {t}: all selected columns exist", want <= have, sorted(want - have))
        for emb in re.findall(r"(\w+)\(([^)]*)\)", sel):
            report(f"table {t}: joined {emb[0]} columns exist", {x.strip() for x in emb[1].split(",")} <= cols(emb[0]), emb)
    for t, keys in d["inserts"]:
        report(f"insert into {t}: all columns exist", set(keys) <= cols(t), sorted(set(keys) - cols(t)))

    for path in d.get("uploads", []):
        oid = int(path.split("/")[0]); cur.execute("select photo_order_id(%s)", (path,)); report(f"photo path {path.split('-')[0]}-…: first segment is the order id the storage policy reads", cur.fetchone()[0] == oid)
    if d.get("uploads"):
        cur.execute("select public, allowed_mime_types from storage.buckets where id='order-photos'"); b = cur.fetchone(); report("photos go to the private order-photos bucket that accepts image/jpeg", b is not None and b[0] is False and "image/jpeg" in b[1])
        cur.execute("select pg_get_constraintdef(oid) from pg_constraint where conrelid='order_photos'::regclass and contype='c'"); cd = " ".join(r[0] for r in cur.fetchall()); report("app stages 'pickup'/'delivery' are allowed by order_photos' check constraint", "pickup" in cd and "delivery" in cd)

if False: pass
cur.execute("select count(*) from pg_publication_tables where pubname='supabase_realtime' and tablename in ('orders','order_status_history')"); report("realtime publication covers orders and order_status_history", cur.fetchone()[0] == 2)
# Result columns the apps read from function results (OUT / TABLE columns)
USED = {"get_machine_board": ["machine_id", "name", "capacity_kg", "state", "free_in_min", "mine"],
        "create_booking": ["new_order_id", "start_at", "end_at", "wait_min"],
        "get_rider_position": ["lat", "lng", "age_sec"],
        "staff_walkins": ["booking_id", "machine_id", "started_at", "ends_at"],
        "owner_summary": ["day", "orders", "completed", "cancelled", "revenue_satang"],
        "owner_attention": ["stuck_notifications", "payments_to_review", "long_unpaid"],
        "owner_list_people": ["id", "display_name", "role", "phone", "has_line", "created_at"],
        "rider_job_list": ["order_id", "status", "service", "capacity_kg", "duration_min", "total_satang", "machine_name", "customer_name", "phone", "address_text", "lat", "lng"]}
for fn, want in USED.items():
    cur.execute("select proargnames, proargmodes from pg_proc where proname=%s and pronamespace='public'::regnamespace", (fn,)); nm, md = cur.fetchone()
    outs = {n for n, m in zip(nm, md) if m in ("t", "o")}
    report(f"{fn}: every result column the app reads exists", set(want) <= outs, sorted(set(want) - outs))

# What the Edge Functions send to the database (they are tested against mocks, so check the names against the real schema here)
EDGE_RPC = {"mark_order_paid": ["p_order_id", "p_provider_ref", "p_amount_satang"], "claim_outbox": ["p_limit"]}
for fn, keys in EDGE_RPC.items():
    cur.execute("select proargnames, proargmodes from pg_proc where proname=%s and pronamespace='public'::regnamespace", (fn,)); nm, md = cur.fetchone()
    ins = {n for n, m in zip(nm, md or ["i"] * len(nm)) if m in ("i", "b", "v")}
    report(f"edge function call {fn}: parameter names match the database", set(keys) == ins, sorted(ins))
for t, cs in {"payments": ["order_id", "provider_ref", "amount_satang", "status"], "orders": ["id", "status", "total_satang", "customer_id"], "notification_outbox": ["id", "order_id", "recipient_line_id", "kind", "payload", "retry_key", "sent_at", "attempts", "last_error"], "profiles": ["id", "line_user_id", "display_name"]}.items():
    report(f"edge functions: columns used in {t} exist", set(cs) <= cols(t), sorted(set(cs) - cols(t)))

sys.exit(0 if ok else 1)

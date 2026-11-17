"""SQL tests for the outbox worker support (04_outbox_worker.sql). Needs 01-04 loaded in a fresh database."""
import psycopg2, sys
DSN = dict(dbname="laundry_v2", user="postgres", host="/var/run/postgresql")
def conn(auto=True):
    c = psycopg2.connect(**DSN); c.autocommit = auto; return c
res = []
def check(n, ok, d=""): res.append(ok); print(("PASS " if ok else "FAIL ") + n + (f" -> {d}" if d != "" else ""))
c = conn(); cur = c.cursor()
def q(cu, s, a=None):
    cu.execute(s, a)
    try: return cu.fetchall()
    except psycopg2.ProgrammingError: return None
def role(cu, r, uid=""): cu.execute("reset role"); cu.execute(f"set role {r}"); cu.execute("select set_config('request.jwt.claim.sub',%s,false)", (str(uid),))

# a customer with a LINE id books -> trigger fills the outbox
cur.execute("insert into auth.users (email, raw_user_meta_data) values ('c@t.dev','{\"line_user_id\":\"Uc1\"}'::jsonb) returning id"); cust = cur.fetchone()[0]
cur.execute("insert into auth.users (email, raw_user_meta_data) values ('r@t.dev','{\"line_user_id\":\"Ur1\"}'::jsonb) returning id"); rider = cur.fetchone()[0]
cur.execute("update profiles set role='rider' where id=%s", (rider,))
cur.execute("insert into auth.users (email, raw_user_meta_data) values ('c2@t.dev','{\"line_user_id\":\"Uc2\"}'::jsonb) returning id"); cust2 = cur.fetchone()[0]
for who, machines in ((cust, (1, 3)), (cust2, (4, 5))):      # two customers: a customer may hold at most 3 active orders
    role(cur, "authenticated", who); addr = q(cur, "insert into addresses (customer_id,address_text,lat,lng) values (%s,'x',13.7383,100.5018) returning id", (who,))[0][0]
    for m in machines:
        q(cur, "select * from create_booking('dry'::service_kind,%s::smallint,1::smallint,%s::smallint,5::numeric,%s::bigint)", (27 if m == 1 else 17, m, addr))
cur.execute("reset role")
rows = q(cur, "select retry_key, attempts, claimed_at, sent_at from notification_outbox order by id")
check("each booking queued a customer message and a rider 'new job' message (8 rows)", len(rows) == 8, len(rows))
check("every row has its own retry key (needed so LINE never duplicates a message)", len({r[0] for r in rows}) == 8 and all(r[1] == 0 and r[2] is None for r in rows))

def claim(cu, n): return q(cu, "select id, attempts from claim_outbox(%s)", (n,))
cur.execute("set role service_role")
a = conn(False); ca = a.cursor(); ca.execute("set role service_role")
first = claim(ca, 3)                                    # worker A claims 3 and has not committed yet
b = conn(); cb = b.cursor(); cb.execute("set role service_role")
second = claim(cb, 50)                                  # worker B runs at the same time
check("worker A got 3 rows, attempts bumped to 1", len(first) == 3 and all(r[1] == 1 for r in first))
check("worker B gets only the other 5 rows (locked rows are skipped, no double sending)", len(second) == 5 and not ({r[0] for r in first} & {r[0] for r in second}), len(second))
a.commit()
check("right after, nothing is claimable (2-minute lease on claimed rows)", claim(cur, 50) == [])
cur.execute("reset role"); cur.execute("update notification_outbox set claimed_at = now() - interval '3 minutes' where id = %s", (first[0][0],))
cur.execute("set role service_role"); again = claim(cur, 50)
check("a row whose lease expired is claimed again with attempts = 2", len(again) == 1 and again[0] == (first[0][0], 2), again)
cur.execute("reset role"); cur.execute("update notification_outbox set sent_at = now() where id = %s", (first[1][0],))
cur.execute("update notification_outbox set attempts = 5, claimed_at = now() - interval '1 hour' where id = %s", (first[2][0],))
cur.execute("update notification_outbox set claimed_at = now() - interval '1 hour' where id = %s", (first[0][0],))
cur.execute("set role service_role"); third = claim(cur, 50)
check("sent rows and rows at 5 attempts are never claimed", {r[0] for r in third} == {first[0][0]} and third[0][1] == 3, third)
cur.execute("reset role"); stuck = q(cur, "select id from outbox_problems"); check("rows stuck at 5 attempts show up in outbox_problems", [s[0] for s in stuck] == [first[2][0]], stuck)
cur.execute("update notification_outbox set sent_at = null, attempts = 0, claimed_at = null"); cur.execute("set role service_role")
check("the batch size is capped at 100 and floored at 1", len(claim(cur, 0)) == 1 and len(claim(cur, 9999)) == 7)
for r_ in ("authenticated", "anon"):
    cur.execute("reset role"); cur.execute(f"set role {r_}")
    try: cur.execute("select * from claim_outbox(5)"); check(f"{r_} can call claim_outbox", False)
    except psycopg2.Error as e: check(f"{r_} cannot call claim_outbox", "permission denied" in str(e), str(e).splitlines()[0])
cur.execute("reset role"); cur.execute("set role authenticated")
try: cur.execute("select * from outbox_problems"); check("customers cannot read outbox_problems", False)
except psycopg2.Error as e: check("customers cannot read outbox_problems", "permission denied" in str(e))
print(f"\n{sum(res)}/{len(res)} passed"); sys.exit(0 if all(res) else 1)

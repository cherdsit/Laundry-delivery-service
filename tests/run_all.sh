#!/usr/bin/env bash
# Runs every test suite from scratch.
# Needs: PostgreSQL 16 on this machine (superuser "postgres" reachable with su), the PostgREST binary, python3 + psycopg2,
#        node 22 with jsdom and @supabase/supabase-js@2.45.4 installed in $NODE_DIR (npm i jsdom @supabase/supabase-js@2.45.4),
#        and the bundled handlers in /tmp/fnbuild (see README).
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; NODE_DIR="${NODE_DIR:-/tmp/jt}"; PGRST="${PGRST:-/tmp/pgrst/postgrest}"; PGRST_CONF="${PGRST_CONF:-/tmp/pgrst/postgrest.conf}"
export ROOT NODE_DIR FN_BUILD="${FN_BUILD:-/tmp/fnbuild}"
FILES="tests/setup_stub.sql tests/setup_postgrest.sql 01_schema.sql 02_functions.sql 03_seed.sql 04_outbox_worker.sql 05_realtime.sql 06_storage_gps.sql 07_owner_staff_tools.sql"
stop_api() { pkill -f "$PGRST" 2>/dev/null; sleep 1; }
load() { stop_api; su postgres -c "psql -q -c 'drop database if exists laundry_v2 with (force)' -c 'create database laundry_v2'" 2>&1 | grep -v NOTICE
  for f in $FILES; do su postgres -c "psql -q -v ON_ERROR_STOP=1 -d laundry_v2 -f $ROOT/$f" 2>&1 | grep -v -e NOTICE -e wal_level -e HINT; done; }
FAILS=0; row() { printf "%-26s %s\n" "$1" "$2"; [ -z "$2" ] || echo "$2" | grep -qE "FAIL|# fail [1-9]|# pass 0 |ok-lines=0|ok-lines=[0-9]* *$" && echo "$2" | grep -qE "FAIL|# fail [1-9]|# pass 0 " && FAILS=$((FAILS+1)); [ -z "$2" ] && FAILS=$((FAILS+1)); }
for t in e2e outbox rider_gps owner_tools; do load; row "sql/$t" "$(su postgres -c "python3 $ROOT/tests/$t.py" 2>&1 | grep -E 'FAIL|passed' | tr '\n' ' ')"; done
for t in functions payments; do row "functions/$t" "$(cd $ROOT && timeout 120 node --test --test-force-exit tests/$t.test.mjs 2>&1 | grep -E '^# (pass|fail)' | tr '\n' ' ')"; done
for t in customer rider staff owner; do cp $ROOT/tests/liff-$t.test.mjs $NODE_DIR/; row "app/$t (mocked backend)" "$(cd $NODE_DIR && OWNER_HTML=$ROOT/liff/owner/index.html timeout 180 node --test --test-force-exit liff-$t.test.mjs 2>&1 | grep -E '^# (pass|fail)' | tr '\n' ' ')"; done
C="$(su postgres -c "python3 $ROOT/tests/contract.py" 2>&1)"; row "contract (apps vs schema)" "$(echo "$C" | grep -E '^FAIL' | head -3 | tr '\n' ' ')checks passed: $(echo "$C" | grep -c '^PASS')"
load; (cd "$(dirname "$PGRST")" && setsid nohup "$PGRST" "$PGRST_CONF" > postgrest.log 2>&1 < /dev/null &); sleep 5
cp $ROOT/tests/realstack/*.mjs $NODE_DIR/
row "real stack (PostgREST)" "$(cd $NODE_DIR && timeout 240 node --test --test-force-exit e2e-realstack.test.mjs 2>&1 | grep -E '^# (pass|fail)' | tr '\n' ' ')"
stop_api; echo; [ "$FAILS" = 0 ] && echo "ALL SUITES PASSED" || echo "SOME SUITES FAILED ($FAILS)"

#!/usr/bin/env bash
# tests.sh — find out why those four tests fail. READ ONLY.
#
#   ./tests.sh
#
# Run from ~/vendorsourcing.
#
# Changes nothing, restarts nothing, deploys nothing. It runs the suite on the
# box and prints the diagnostic blocks that the TAP summary swallows, plus the
# two things needed to read them: how deploy.sh invokes the tests, and whether
# the API and worker were actually restarted (they were not — the deploy
# aborted — but it is worth seeing rather than taking my word for it).
#
# Output is capped so it stays readable.

set -uo pipefail

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE'
set -uo pipefail
cd /opt/vendorsourcing || exit 1

hr() { printf '\n\033[1m══ %s\033[0m\n' "$*"; }

hr "how deploy.sh runs the tests"
grep -n -i -B2 -A6 'test' infra/scripts/deploy.sh | head -50

hr "test scripts in package.json"
node -p "JSON.stringify(require('./package.json').scripts, null, 2)" 2>/dev/null \
  || echo "  could not read package.json"

hr "is the running API the new code?"
# If osmRoutes were live this returns 400/401, not 404. 404 means the old
# process is still serving.
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST \
         -H 'content-type: application/json' -d '{}' \
         http://127.0.0.1:3000/api/osm/status 2>/dev/null || echo "---")
echo "  POST /api/osm/status -> $code   (404 = old code still running)"
systemctl is-active vendorsourcing-api vendorsourcing-worker 2>/dev/null \
  | sed 's/^/  /' || true
echo "  api started: $(systemctl show -p ActiveEnterTimestamp --value vendorsourcing-api 2>/dev/null)"

hr "the four failures, in full"
# Each test run separately so one failure's output cannot be confused with
# another's, and so a crash in one does not hide the rest.
for t in test/leak.test.mjs test/requalify.test.mjs test/rls.test.mjs test/sweep.test.mjs; do
  printf '\n\033[1m── %s\033[0m\n' "$t"
  [ -f "$t" ] || { echo "  not found"; continue; }
  node --test "$t" 2>&1 \
    | grep -v '^# \(subtest\|Subtest\)' \
    | sed -n '1,120p' \
    | sed 's/^/  /'
done

hr "does any of them enumerate tables?"
# If they assert over a list of tables or policies, osm_queue being new is the
# whole story and the fix is to add it to that list.
grep -n -i 'osm\|information_schema\|pg_policies\|pg_tables\|tablename\|relname' \
  test/leak.test.mjs test/rls.test.mjs test/requalify.test.mjs test/sweep.test.mjs \
  2>/dev/null | head -40 | sed 's/^/  /'

hr "migrations present on the box"
ls -1 db/migrations | tail -6 | sed 's/^/  /'
REMOTE

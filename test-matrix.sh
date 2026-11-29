#!/usr/bin/env bash
# test-matrix.sh — run the same suite three ways and compare. READ ONLY.
#
#   ./test-matrix.sh
#
# Run from ~/vendorsourcing.
#
# The four tests pass individually and fail as a suite. That rules out the new
# table breaking an assertion and points at the test files interfering with
# each other — `node --test` runs files in PARALLEL by default (one per CPU,
# so two at a time on a t4g.small), and if they share one database they can
# truncate tables from under each other.
#
# Three runs, same tests:
#
#   1. exactly as deploy.sh invokes them
#   2. forced to one file at a time
#   3. each of the four on its own
#
# If 2 and 3 pass and 1 fails, it is parallelism and shared state, not us.
#
# Changes nothing. Prints a summary, not the full logs.

set -uo pipefail

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE'
set -uo pipefail
cd /opt/vendorsourcing || exit 1

hr() { printf '\n\033[1m══ %s\033[0m\n' "$*"; }

hr "what deploy.sh actually runs"
grep -n -i -B1 -A4 'npm test\|node --test\|test suite' infra/scripts/deploy.sh \
  | head -30 | sed 's/^/  /'
echo
echo "  npm scripts:"
node -p "JSON.stringify(require('./package.json').scripts, null, 2)" 2>/dev/null \
  | sed 's/^/    /'

hr "which database do the tests use?"
# If the tests point at the same database the app serves, parallel files are
# fighting over live rows — and so is the worker, if it is running.
for v in DATABASE_URL APP_DATABASE_URL OWNER_DATABASE_URL TEST_DATABASE_URL; do
  val=$(grep -E "^${v}=" .env 2>/dev/null | head -1 | cut -d= -f2-)
  if [ -n "${val:-}" ]; then
    # Host and database name only. No credentials printed.
    echo "  $v = $(printf '%s' "$val" | sed -E 's#^[a-z]+://[^@]*@#…@#')"
  else
    echo "  $v = (unset)"
  fi
done
echo
echo "  worker running during tests? $(systemctl is-active vendorsourcing-worker 2>/dev/null)"
echo "  cpus: $(nproc)"

summarize() {
  local label="$1"; shift
  local out rc
  out=$("$@" 2>&1); rc=$?
  local pass fail names
  pass=$(printf '%s\n' "$out" | grep -m1 '^# pass'  | tr -d '#')
  fail=$(printf '%s\n' "$out" | grep -m1 '^# fail'  | tr -d '#')
  names=$(printf '%s\n' "$out" | grep -E '^not ok [0-9]+ - ' | sed 's/^not ok [0-9]* - //')
  printf '  %-34s %-10s %-10s rc=%s\n' "$label" "${pass:-pass ?}" "${fail:-fail ?}" "$rc"
  [ -n "$names" ] && printf '%s\n' "$names" | sed 's/^/        x /'
  return 0
}

hr "1 · all files, default (parallel)"
summarize "node --test test/" node --test test/

hr "2 · all files, one at a time"
summarize "--test-concurrency=1" node --test --test-concurrency=1 test/

hr "3 · the four, individually"
for t in test/leak.test.mjs test/requalify.test.mjs test/rls.test.mjs test/sweep.test.mjs; do
  [ -f "$t" ] || { echo "  $t not found"; continue; }
  summarize "$(basename "$t")" node --test "$t"
done

hr "do they share a database or truncate?"
grep -n -i 'truncate\|delete from\|beforeEach\|before(\|createOrg\|DATABASE_URL' \
  test/leak.test.mjs test/requalify.test.mjs test/rls.test.mjs test/sweep.test.mjs \
  2>/dev/null | head -30 | sed 's/^/  /'
REMOTE

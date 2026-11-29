#!/usr/bin/env bash
# suite.sh — prove why the suite fails, fix it if the evidence says so, deploy.
#
#   ./suite.sh
#
# Run from ~/vendorsourcing.
#
# THE HYPOTHESIS
#
#   npm test  ->  node --test test/*.test.mjs
#
# node --test runs FILES in parallel, two at a time on a 2-vCPU box. Four of
# the files delete from vendors / vendor_emails / crawl_queue / towns in their
# before() hooks, against the one database, with no TEST_DATABASE_URL. Alone
# each passes. Together they wipe each other's fixtures.
#
# THE EXPERIMENT
#
#   A  npm test                                  (as deploy.sh runs it)
#   B  node --test --test-concurrency=1 test/*.test.mjs
#
# A failing and B passing confirms it. Anything else and this stops without
# changing a thing, because then the diagnosis is wrong.
#
# My last attempt at this ran `node --test test/` — a directory, not the glob —
# which Node treated as one test file named "test" and failed. That is why the
# earlier table showed "pass 0 fail 1" twice and told us nothing.

set -uo pipefail

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "what the failing run actually said"
# /tmp/vs-test.log is what deploy.sh captured. The TAP diagnostic under each
# `not ok` is the real message; deploy.sh only ever showed the headline.
ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE'
set -uo pipefail
L=/tmp/vs-test.log
if [ ! -f "$L" ]; then
  echo "  (no /tmp/vs-test.log on the box — it may have been cleared)"
  exit 0
fi
echo "  $(stat -c '%y' "$L" 2>/dev/null || stat -f '%Sm' "$L")"
echo
# Pull each failing file's block: the `not ok` line and the indented YAML
# diagnostic that follows it, which holds the assertion and the stack.
awk '
  /^not ok/            { show = 1 }
  show                 { print "  " $0 }
  show && /^[^ \t]/ && !/^not ok/ { show = 0 }
' "$L" | head -120
echo
echo "  --- any error text in the log ---"
grep -n -i 'error:\|AssertionError\|expected\|actual\|ECONN\|timeout\|deadlock\|violates' "$L" \
  | head -30 | sed 's/^/  /'
REMOTE

say "the experiment"
# Both runs happen in ONE ssh session, which writes its own verdict to a file.
# Running the suite again just to read the answer back would double a job that
# takes a minute, for nothing.
ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE'
set -uo pipefail
cd /opt/vendorsourcing || exit 1

report() {   # report <label> <output>
  local p f
  p=$(printf '%s\n' "$2" | grep -m1 '^# pass' | grep -o '[0-9]*')
  f=$(printf '%s\n' "$2" | grep -m1 '^# fail' | grep -o '[0-9]*')
  printf '  %-46s pass %-5s fail %-5s\n' "$1" "${p:-?}" "${f:-?}"
  printf '%s\n' "$2" | grep -E '^not ok [0-9]+ - ' | sed 's/^not ok [0-9]* - /        x /'
  printf '%s' "${f:-99}"
}

outA=$(npm test 2>&1)
fA=$(report "A  npm test (parallel, as deploy.sh)" "$outA")

outB=$(node --test --test-concurrency=1 test/*.test.mjs 2>&1)
fB=$(report "B  --test-concurrency=1 (serial)" "$outB")

echo
if   [ "$fA" -gt 0 ] && [ "$fB" = "0" ]; then V=parallel
elif [ "$fA" = "0" ] && [ "$fB" = "0" ]; then V=both-pass
else                                          V=other; fi
echo "$V" > /tmp/vs-verdict
echo "  verdict: $V   (A failed $fA, B failed $fB)"
REMOTE

V=$(ssh -4 -i "$KEY" "$BOX" 'cat /tmp/vs-verdict 2>/dev/null' | tr -d '[:space:]')

say "verdict: ${V:-unknown}"

case "${V:-unknown}" in
  parallel)
    echo "  Parallel fails, serial passes. Confirmed."
    echo
    python3 - <<'PY'
old = '"test": "node --test test/*.test.mjs"'
new = '"test": "node --test --test-concurrency=1 test/*.test.mjs"'
s = open('package.json').read()
if new in s:
    print("  package.json already serial")
elif old in s:
    open('package.json', 'w').write(s.replace(old, new, 1))
    print("  package.json — test script is now serial")
else:
    raise SystemExit("  ! could not find the test script in package.json — "
                     "add --test-concurrency=1 by hand")
PY
    [ $? -ne 0 ] && exit 1
    say "deploying"
    exec ./wire.sh
    ;;
  both-pass)
    cat <<'EOF'
  Both pass now, so the failure during the deploy was transient — most
  likely the worker was mid-crawl and competing for the same rows.

  Nothing changed here. Re-run ./wire.sh to deploy, and if it fails the
  same way again the worker is the thing to stop first.
EOF
    ;;
  *)
    cat <<'EOF'
  Not what I predicted. Serial did not come back clean, so the tests are
  failing for a reason other than parallelism and serialising them would
  only hide it.

  Nothing was changed and nothing was deployed. Paste the output above.
EOF
    exit 1
    ;;
esac

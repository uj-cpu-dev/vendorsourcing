#!/usr/bin/env bash
# finish.sh — confirm the OOM, give the test run some headroom, deploy.
#
#   ./finish.sh
#
# Run from ~/vendorsourcing.
#
# WHAT THE EVIDENCE SAYS
#
# The four "failures" were SIGKILL with a null exit code — the kernel killed
# them. Run outside a deploy, the same suite passes 326 assertions. So nothing
# is wrong with the tests; the box ran out of memory during the deploy, which
# had just done npm ci, tsc and vite build with Postgres, the API and the
# worker all resident on 2GB.
#
# My parallelism theory was wrong too: on 2 vCPUs Node already defaults to one
# test file at a time, so --test-concurrency=1 changes nothing. I have left it
# out rather than add a line that looks like a fix and is not one.
#
# THE FIX
#
# Stop the worker for the duration of the test run. deploy.sh already restarts
# it further down, so this borrows memory it is not using and gives it back a
# minute later. Applied only if this script can see that restart line — if the
# worker would not come back up, it does nothing.
#
# Nothing is patched and nothing is deployed unless the OOM is confirmed.

set -uo pipefail

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · was it the OOM killer?"
ssh -4 -i "$KEY" "$BOX" bash -s > /tmp/vs-oom.txt 2>&1 <<'REMOTE'
set -uo pipefail
echo "--- kernel oom kills ---"
n=0
if out=$(journalctl -k --since '-6 hours' 2>/dev/null \
         | grep -i 'out of memory\|oom-kill\|Killed process'); then
  printf '%s\n' "$out" | tail -20
  n=$(printf '%s\n' "$out" | grep -ci 'killed process\|oom-kill')
fi
if [ "$n" = 0 ]; then
  if out=$(dmesg 2>/dev/null | grep -i 'out of memory\|oom-kill\|Killed process'); then
    printf '%s\n' "$out" | tail -20
    n=$(printf '%s\n' "$out" | grep -ci 'killed process\|oom-kill')
  fi
fi
echo "OOMCOUNT=$n"

echo "--- memory ---"
free -m
echo "swap devices:"; swapon --show 2>/dev/null || echo "  none"

echo "--- who is resident now (top 8 by RSS) ---"
ps -eo rss,comm --sort=-rss | head -9 | awk '{printf "  %6.0f MB  %s\n", $1/1024, $2}'

echo "--- does deploy.sh restart the worker? ---"
grep -n 'restart vendorsourcing-worker\|systemctl.*worker' /opt/vendorsourcing/infra/scripts/deploy.sh \
  | sed 's/^/  /' || echo "  NO WORKER RESTART FOUND"
REMOTE

cat /tmp/vs-oom.txt | sed 's/^/  /'

OOM=$(grep -o 'OOMCOUNT=[0-9]*' /tmp/vs-oom.txt | head -1 | cut -d= -f2)
OOM=${OOM:-0}
RESTARTS=no
grep -q 'restart vendorsourcing-worker' /tmp/vs-oom.txt && RESTARTS=yes

say "2 · verdict"
if [ "$OOM" = "0" ]; then
  cat <<'EOF'
  No OOM kill recorded in the kernel log.

  SIGKILL with a null exit code still points that way — the log may simply
  have rotated, or the kill came from a cgroup memory limit that journalctl
  -k does not show. But I am not going to patch deploy.sh on a hunch.

  Nothing changed, nothing deployed. Two honest options:

    a) Re-run ./wire.sh as-is. Both test runs pass now, so it may well
       go straight through, and if it fails the same way we will have a
       fresh kernel log to read.

    b) Paste the memory numbers above and I will work out what actually
       needs to give.
EOF
  exit 0
fi

echo "  $OOM OOM kill(s) in the kernel log. Confirmed."

if [ "$RESTARTS" != yes ]; then
  cat <<'EOF'

  But deploy.sh has no `systemctl restart vendorsourcing-worker` line, so
  stopping the worker would leave it down. Not doing that.

  Nothing changed. Paste the deploy.sh listing above.
EOF
  exit 1
fi
echo "  deploy.sh restarts the worker later, so stopping it now is safe."

say "3 · patching deploy.sh"
scp -q -4 -i "$KEY" "$BOX:/opt/vendorsourcing/infra/scripts/deploy.sh" /tmp/vs-deploy.sh \
  || { echo "could not fetch deploy.sh"; exit 1; }
cp /tmp/vs-deploy.sh /tmp/vs-deploy.sh.bak

python3 - <<'PY' || exit 1
p = '/tmp/vs-deploy.sh'
s = open(p).read()

marker = 'systemctl stop vendorsourcing-worker'
if marker in s:
    print("  already patched")
    raise SystemExit(0)

old = '  step "running the test suite"\n'
if old not in s:
    raise SystemExit('  ! could not find the test step in deploy.sh')

new = ('  step "running the test suite"\n'
       '  # The suite opens a pg pool per test file. On a 2GB box, with the\n'
       '  # builds above still resident, that was enough for the kernel to\n'
       '  # SIGKILL four of them. The worker is restarted below either way,\n'
       '  # so borrow its memory for the next minute.\n'
       '  sudo systemctl stop vendorsourcing-worker 2>/dev/null || true\n')

open(p, 'w').write(s.replace(old, new, 1))
print("  worker is now stopped for the test run")
PY

# Keep the box's copy and the repo's copy the same, or the next rsync reverts it.
if [ -f infra/scripts/deploy.sh ]; then
  cp /tmp/vs-deploy.sh infra/scripts/deploy.sh
  echo "  copied into infra/scripts/deploy.sh so rsync keeps it"
else
  echo "  ! infra/scripts/deploy.sh not in this checkout — sending to the box only"
  scp -q -4 -i "$KEY" /tmp/vs-deploy.sh "$BOX:/opt/vendorsourcing/infra/scripts/deploy.sh"
fi

say "4 · deploying"
exec ./wire.sh

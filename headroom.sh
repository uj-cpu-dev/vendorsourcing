#!/usr/bin/env bash
# headroom.sh — 2GB swap on the box, a worker restart in deploy.sh, deploy.
#
#   ./headroom.sh
#
# Run from ~/vendorsourcing.
#
# TWO THINGS, BOTH CONFIRMED BY THE KERNEL LOG AND BY deploy.sh ITSELF
#
# 1. Each test process peaks at ~745MB against ~746MB available, with no swap
#    at all. That is why the suite passes by hand and dies mid-deploy: it sits
#    exactly on the line. A 2GB swapfile moves the line. Postgres holds 479MB
#    plus 507MB shared on a 1834MB box, so there is no trimming to be done
#    elsewhere.
#
#    swappiness is set to 10, not the default 60 — swap as a safety net under
#    real pressure, not a routine place to put warm pages. Swapping Postgres'
#    working set to EBS would be worse than the problem.
#
# 2. deploy.sh restarts the API and NEVER the worker. Every deploy you have
#    done has left the worker on old code — it is running this morning's build
#    right now. Without this, the queue drain loop we just wired in would
#    never execute, and the Run button would appear to do nothing at all.
#
# Idempotent. Re-running adds no second swapfile and no second restart line.

set -uo pipefail

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }
[ -f infra/scripts/deploy.sh ] || { echo "no infra/scripts/deploy.sh in this checkout"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · swap on the box"
ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE'
set -uo pipefail

if [ -n "$(swapon --show --noheadings 2>/dev/null)" ]; then
  echo "  swap already active:"
  swapon --show | sed 's/^/    /'
else
  avail_gb=$(df --output=avail -BG / | tail -1 | tr -dc '0-9')
  echo "  free on /: ${avail_gb}G"
  if [ "${avail_gb:-0}" -lt 6 ]; then
    echo "  ! only ${avail_gb}G free — not creating a 2G swapfile. Stopping."
    exit 1
  fi

  echo "  creating /swapfile (2G)"
  sudo fallocate -l 2G /swapfile 2>/dev/null \
    || sudo dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  echo "  active:"
  swapon --show | sed 's/^/    /'
fi

# Survive a reboot. The box already says "*** System restart required ***",
# so this mattering is not hypothetical.
if grep -q '^/swapfile' /etc/fstab 2>/dev/null; then
  echo "  fstab entry already there"
else
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  echo "  added to /etc/fstab"
fi

# 10, not the default 60: a net for real pressure, not somewhere to park warm
# pages. Paging Postgres' working set out to EBS would be its own incident.
if [ "$(cat /proc/sys/vm/swappiness)" != "10" ]; then
  echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-vendorsourcing.conf >/dev/null
  sudo sysctl -q -w vm.swappiness=10
  echo "  swappiness -> 10"
else
  echo "  swappiness already 10"
fi

echo
free -m | sed 's/^/  /'
REMOTE

[ $? -ne 0 ] && { echo; echo "swap step failed — nothing deployed."; exit 1; }

say "2 · worker restart in deploy.sh"
cp -n infra/scripts/deploy.sh infra/scripts/deploy.sh.bak 2>/dev/null || true

python3 - <<'PY' || exit 1
import re, sys
p = 'infra/scripts/deploy.sh'
s = open(p).read()

if re.search(r'restart\s+vendorsourcing-worker', s):
    print("  already restarts the worker")
    raise SystemExit(0)

anchor = 'sudo systemctl restart vendorsourcing-api || die "systemctl restart failed"'
if s.count(anchor) != 1:
    # Fall back to any api restart line, still requiring it to be unique.
    ms = [m for m in re.finditer(r'^.*systemctl restart vendorsourcing-api.*$', s, re.M)]
    if len(ms) != 1:
        raise SystemExit("  ! found %d api-restart lines — add the worker "
                         "restart by hand" % len(ms))
    end = ms[0].end()
else:
    end = s.find(anchor) + len(anchor)

add = ('\n\n'
       'step "restarting the worker"\n'
       '# Was missing entirely, so every deploy left the worker on the old\n'
       '# build. The queue drain loop lives in the worker, so without this\n'
       '# the Run button releases rows that nothing ever picks up.\n'
       'sudo systemctl restart vendorsourcing-worker || die "worker restart failed"')

open(p, 'w').write(s[:end] + add + s[end:])
print("  worker restart added after the API restart")
PY

echo
echo "  the restart section now reads:"
grep -n -A3 'restarting the API\|restarting the worker' infra/scripts/deploy.sh \
  | sed 's/^/    /'

bash -n infra/scripts/deploy.sh \
  || { echo "  ! patched deploy.sh is not valid bash — restoring"; \
       cp infra/scripts/deploy.sh.bak infra/scripts/deploy.sh; exit 1; }
echo "  deploy.sh still parses"

say "3 · deploying"
exec ./wire.sh

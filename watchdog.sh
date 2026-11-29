#!/usr/bin/env bash
# watchdog.sh — stop systemd shooting the worker, and stop rows stranding.
#
#   ./watchdog.sh
#
# Run from ~/vendorsourcing, with osm-worker.ts in ~/Downloads.
#
# THE DIAGNOSIS
#
#   Main process exited, code=dumped, status=6/ABRT
#   Failed with result 'watchdog'
#
# at 15:35, 15:50, 16:04, 16:18, 16:32, 16:46, 17:01 — every fourteen
# minutes. MemoryPeak was 99MB of 1834MB, so this was never memory. systemd's
# watchdog expects a periodic ping and SIGABRTs the process when it stops
# arriving.
#
# It stopped arriving because of the drain loop I wrote:
#
#     await beat('crawling', ...);        <- once
#     for (;;) {
#       const r = await runOsmCrawl(...); <- minutes, repeatedly
#       if (r.sitesCrawled === 0) break;
#     }
#
# beat() is outside the loop. The Google path returns to the main loop
# between units of work; mine never did, so the worker crawled happily and
# said nothing to systemd until it was killed.
#
# TWO CHANGES
#
#   1. beat() after every batch, inside the loop.
#   2. The queue reclaims its own stale rows. runOsmCrawl hands rows back
#      when a BATCH fails; it cannot when the PROCESS dies, which is what
#      stranded 266 rows at 15:04. pendingOsmOrgs now releases anything
#      'crawling' for over fifteen minutes — and fails it instead after
#      three attempts, in case one row is what kills the worker.
#
# Nothing is deployed unless both changes verify and the build passes.

set -uo pipefail

DL="${HOME}/Downloads"
BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }
[ -x ./wire.sh ] || { echo "wire.sh not here — it does the build and deploy"; exit 1; }
[ -f "$DL/osm-worker.ts" ] || { echo "osm-worker.ts is not in $DL"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · the evidence, before changing anything"
ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE' || echo "  (could not reach the box)"
set -uo pipefail
echo "  the watchdog setting:"
systemctl show vendorsourcing-worker -p WatchdogUSec -p WatchdogSignal \
  -p Restart -p RestartUSec 2>/dev/null | sed 's/^/    /'
echo
echo "  what beat() does — this is what has to ping it:"
grep -n -A12 'async function beat\|const beat =' /opt/vendorsourcing/src/worker/index.ts \
  2>/dev/null | head -20 | sed 's/^/    /' || echo "    (not found)"
echo
echo "  where beat() is called in the osm loop today:"
grep -n 'beat(' /opt/vendorsourcing/src/worker/index.ts | sed 's/^/    /'
REMOTE

say "2 · releasing the stranded rows"
ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE' || echo "  (could not reach the box)"
set -uo pipefail
cd /opt/vendorsourcing || exit 1
URL=$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2- | tr -d '"'"'"'')
docker exec -i vendorsourcing-db psql "$URL" -At -c "
  update osm_queue
     set status = case when attempts >= 3 then 'failed' else 'ready' end,
         claimed_at = null
   where status = 'crawling' and claimed_at < now() - interval '15 minutes';" \
  </dev/null 2>&1 | sed 's/^/  /'
docker exec -i vendorsourcing-db psql "$URL" -At -F' | ' -c "
  select status, count(*)::text from osm_queue group by status order by 2 desc;" \
  </dev/null 2>&1 | sed 's/^/  /'
REMOTE

say "3 · beat() inside the loop"
cp -n src/worker/index.ts src/worker/index.ts.bak-watchdog 2>/dev/null || true

python3 - <<'PY' || exit 1
import re, sys
p = 'src/worker/index.ts'
s = open(p, encoding='utf-8').read()

if 'osm batch pinged' in s:
    print("  already done"); raise SystemExit(0)

# The line that logs a finished batch is inside the loop and unique, so it is
# the anchor. A beat right after it means systemd hears from us once per
# batch instead of once per queue.
anchor = "      if (r.sitesCrawled === 0) break;"
if s.count(anchor) != 1:
    sys.exit(f"  ! anchor found {s.count(anchor)} times — add the beat by hand:\n"
             "      put `await beat('crawling', undefined, '...');` immediately\n"
             "      after `if (r.sitesCrawled === 0) break;` in the osm loop")

add = (anchor + "\n"
       "      // osm batch pinged: systemd's watchdog expects to hear from us\n"
       "      // periodically, and this loop can run for hours. Without a beat\n"
       "      // per batch it SIGABRTs the worker — which it did seven times\n"
       "      // on 28 Nov, every fourteen minutes, stranding whatever was in\n"
       "      // flight each time.\n"
       "      await beat('crawling', undefined,\n"
       "                 `${r.sitesCrawled} read, ${r.withEmail} found`);")

open(p, 'w', encoding='utf-8').write(s.replace(anchor, add, 1))
print("  beat() now runs after every batch")
PY

echo
grep -n -A3 'sitesCrawled === 0' src/worker/index.ts | head -12 | sed 's/^/    /'

say "4 · the self-healing reclaim"
cp -n src/worker/osm.ts src/worker/osm.ts.bak-watchdog 2>/dev/null || true
cp "$DL/osm-worker.ts" src/worker/osm.ts && echo "  src/worker/osm.ts replaced"

if ! python3 - <<'PY'
import re, sys
s = open('src/worker/osm.ts', encoding='utf-8').read()
body = re.sub(r'/\*.*?\*/', '', s, flags=re.S)
body = '\n'.join(l for l in body.split('\n') if not l.lstrip().startswith('//'))

for needle, label in [
    ('function reclaimStale', 'stale rows are reclaimed'),
    ("interval '15 minutes'", 'after fifteen minutes'),
    ('attempts >= 3',         'and failed after three attempts'),
    ('await reclaimStale(c)', 'called on every cycle'),
]:
    if needle not in body:
        sys.exit(f"  ! {label}: missing")
    print("  " + label)
PY
then
  echo "  restoring"
  cp src/worker/osm.ts.bak-watchdog src/worker/osm.ts 2>/dev/null || true
  cp src/worker/index.ts.bak-watchdog src/worker/index.ts 2>/dev/null || true
  exit 1
fi

say "5 · building and deploying"
exec ./wire.sh

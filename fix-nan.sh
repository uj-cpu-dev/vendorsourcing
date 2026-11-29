#!/usr/bin/env bash
# fix-nan.sh — stop the loop now, then fix the cause.
#
#   ./fix-nan.sh
#
# Run from ~/vendorsourcing, with osm-worker.ts, osm-routes.ts and Queue.tsx
# in ~/Downloads.
#
# THE BUG
#
#   const limit = opts.limit ?? 150;
#
# `??` catches null and undefined. It does not catch NaN, which is what
# Number() returns for an unset environment variable — so NaN was passed to
# Postgres as a query parameter and came back as
#
#   invalid input syntax for type bigint: "NaN"
#
# every thirty seconds, forever, with 100 rows released and nothing read.
#
# FOUR CHANGES
#
#   1. Every number is validated before anything is claimed. A bad value
#      falls back to its default with a warning instead of reaching SQL.
#   2. A failed batch backs off — 1, 2, 4 … minutes to a cap of 30 — rather
#      than retrying every cycle. pendingOsmOrgs stays quiet during that, so
#      the loop genuinely stops instead of just logging less.
#   3. Rows claimed by a batch that then failed are handed back automatically.
#   4. A Stop button, and POST /api/osm/stop behind it. Clear was the only
#      way to halt a run, and clear deletes — stopping a batch meant throwing
#      away the other 128,000 rows. Stop puts released rows back to waiting
#      and leaves everything in place.
#
# This script stops the loop FIRST, over ssh, because the deploy takes a few
# minutes and there is no reason to let it keep failing through them.

set -uo pipefail

DL="${HOME}/Downloads"
BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }
[ -x ./wire.sh ] || { echo "wire.sh not here — it does the build and deploy"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · files"
missing=0
for f in osm-worker.ts osm-routes.ts Queue.tsx; do
  if [ -f "$DL/$f" ]; then printf '  \033[32m✓\033[0m %s\n' "$f"
  else printf '  \033[31m•\033[0m %s — not in %s\n' "$f" "$DL"; missing=1; fi
done
[ "$missing" = 1 ] && { echo; echo "Download all three first. Nothing changed."; exit 1; }

say "2 · stopping the loop now"
# Un-release the stuck rows immediately. The worker then finds nothing to do
# and goes quiet while the build runs. Nothing is deleted — these go back to
# waiting and can be released again once the fix is live.
ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE' || echo "  (could not reach the box — the deploy below still fixes it)"
set -uo pipefail
cd /opt/vendorsourcing || exit 1
URL=$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2- | tr -d '"'"'"'')
docker exec -i vendorsourcing-db psql "$URL" -At -c "
  update osm_queue
     set status = 'waiting', claimed_at = null
   where status in ('ready','crawling');" 2>&1 | sed 's/^/  /'
docker exec -i vendorsourcing-db psql "$URL" -At -F' | ' -c "
  select status, count(*)::text from osm_queue group by status order by 2 desc;" \
  2>&1 | sed 's/^/  /'
echo "  worker should fall quiet within 30s"
REMOTE

say "3 · putting the files in place"
cp -n src/worker/osm.ts         src/worker/osm.ts.bak-nan         2>/dev/null || true
cp -n src/api/routes/osm.ts     src/api/routes/osm.ts.bak-nan     2>/dev/null || true
cp -n web/src/screens/Queue.tsx web/src/screens/Queue.tsx.bak-nan 2>/dev/null || true

cp "$DL/osm-worker.ts" src/worker/osm.ts         && echo "  src/worker/osm.ts"
cp "$DL/osm-routes.ts" src/api/routes/osm.ts     && echo "  src/api/routes/osm.ts"
cp "$DL/Queue.tsx"     web/src/screens/Queue.tsx && echo "  web/src/screens/Queue.tsx"

say "4 · checking what actually went in"
if ! python3 - <<'PY'
import re, sys

w = open('src/worker/osm.ts', encoding='utf-8').read()

def code_only(s: str) -> str:
    """Strip comments before pattern-matching.

    The file documents the bug it fixes, so a naive search for
    `opts.limit ??` finds the sentence explaining it and reports the bug as
    still present. That is twice today a check has failed against its own
    documentation.
    """
    s = re.sub(r'/\*.*?\*/', '', s, flags=re.S)
    return '\n'.join(l for l in s.split('\n') if not l.lstrip().startswith('//'))

body = code_only(w)

# The exact shape of the bug must be gone from the CODE.
if re.search(r'opts\.(limit|concurrency)\s*\?\?', body):
    sys.exit("  ! `opts.limit ?? n` is still there — that IS the bug")
print("  no `?? default` on numeric options")

for needle, label in [
    ('function count(',  'numbers validated before the query'),
    ('Number.isFinite',  'NaN and Infinity rejected explicitly'),
    ('quietUntil',       'failures back off instead of looping'),
    ("status = 'ready', claimed_at = null", 'a failed batch hands its rows back'),
]:
    if needle not in body:
        sys.exit(f"  ! {label}: missing")
    print("  " + label)

r = open('src/api/routes/osm.ts', encoding='utf-8').read()
if "'/api/osm/stop'" not in r:
    sys.exit("  ! no /api/osm/stop endpoint")
print("  /api/osm/stop exists")

q = open('web/src/screens/Queue.tsx', encoding='utf-8').read()
if 'function stop(' not in q or '/api/osm/stop' not in q:
    sys.exit("  ! Queue.tsx has no Stop button")
print("  the Stop button is wired")
PY
then
  echo "  restoring the previous files"
  for f in src/worker/osm.ts src/api/routes/osm.ts web/src/screens/Queue.tsx; do
    cp "$f.bak-nan" "$f" 2>/dev/null || true
  done
  exit 1
fi

say "5 · building and deploying"
exec ./wire.sh

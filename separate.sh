#!/usr/bin/env bash
# separate.sh — give the queue its own results, then build and deploy.
#
#   ./separate.sh
#
# Run from ~/vendorsourcing, with the four files in ~/Downloads.
#
# WHAT CHANGES
#
# The queue stops creating contractors. It keeps what it finds in its own
# table and the Queue tab shows it, with its own CSV. vendors and
# vendor_emails are not touched by this path at all, so the Contractors
# numbers stay purely what Google Places was paid for.
#
#   035_osm_results.sql   drops osm_queue.vendor_id, adds emails/confidence/
#                         source_url, indexes the results list
#   src/worker/osm.ts     writes results to osm_queue, nothing else
#   src/api/routes/osm.ts adds GET /api/osm/results
#   web/src/screens/Queue.tsx   the table, search, paging, CSV
#
# One existing file also has to change: worker/index.ts logs
# `r.vendorsCreated`, and that field no longer exists — there are no
# contractors to count. Without this the API build fails.
#
# Nothing is deployed unless every file is present and the build passes.

set -uo pipefail

DL="${HOME}/Downloads"
[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }
[ -x ./wire.sh ] || { echo "wire.sh not here — it does the build and deploy"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · checking the files are in Downloads"
missing=0
for f in 035_osm_results.sql osm-worker.ts osm-routes.ts Queue.tsx; do
  if [ -f "$DL/$f" ]; then printf '  \033[32m✓\033[0m %s\n' "$f"
  else printf '  \033[31m•\033[0m %s — not in %s\n' "$f" "$DL"; missing=1; fi
done
[ "$missing" = 1 ] && { echo; echo "Download all four first. Nothing changed."; exit 1; }

say "2 · putting them in place"
cp -n db/migrations/034_osm_queue.sql db/migrations/034_osm_queue.sql.bak 2>/dev/null || true
cp -n src/worker/osm.ts            src/worker/osm.ts.bak            2>/dev/null || true
cp -n src/api/routes/osm.ts        src/api/routes/osm.ts.bak        2>/dev/null || true
cp -n web/src/screens/Queue.tsx    web/src/screens/Queue.tsx.bak    2>/dev/null || true
cp -n src/worker/index.ts          src/worker/index.ts.bak          2>/dev/null || true

cp "$DL/035_osm_results.sql" db/migrations/035_osm_results.sql && echo "  db/migrations/035_osm_results.sql"
cp "$DL/osm-worker.ts"       src/worker/osm.ts                 && echo "  src/worker/osm.ts"
cp "$DL/osm-routes.ts"       src/api/routes/osm.ts             && echo "  src/api/routes/osm.ts"
cp "$DL/Queue.tsx"           web/src/screens/Queue.tsx         && echo "  web/src/screens/Queue.tsx"

say "3 · the log line in worker/index.ts"
# runOsmCrawl no longer returns vendorsCreated or emailsStored. Anchored on
# the exact text written by wire.sh, with a regex fallback in case the line
# was reflowed by an editor since.
python3 - <<'PY' || exit 1
import re, sys
p = 'src/worker/index.ts'
s = open(p, encoding='utf-8').read()

if 'nothingFound' in s:
    print("  already updated"); raise SystemExit(0)

if 'vendorsCreated' not in s:
    print("  ! no reference to vendorsCreated found.")
    print("    If the API build then fails on osm.ts fields, paste the error.")
    raise SystemExit(0)

old = '${r.vendorsCreated} new contractors, '
new = '${r.nothingFound} with none, '
if old in s:
    s = s.replace(old, new, 1)
else:
    # Same thing, whatever whitespace it ended up with.
    s2, n = re.subn(r'\$\{r\.vendorsCreated\}[^,]*,\s*', new, s, count=1)
    if n == 0:
        raise SystemExit("  ! could not rewrite the log line — "
                         "replace r.vendorsCreated with r.nothingFound by hand")
    s = s2

open(p, 'w', encoding='utf-8').write(s)
print("  log line now reports how many published nothing")
PY

echo
grep -n 'osm batch\|nothingFound\|vendorsCreated' src/worker/index.ts | sed 's/^/    /'

say "4 · confirming nothing in the queue path writes to vendors"
# The whole point of this change. Worth asserting rather than assuming.
if grep -n 'insert into vendors\|insert into vendor_emails' src/worker/osm.ts; then
  echo "  ! src/worker/osm.ts still writes contractors — stopping."
  exit 1
fi
echo "  src/worker/osm.ts: no writes to vendors or vendor_emails"
if grep -qn 'vendor' src/api/routes/osm.ts; then
  echo "  note: routes/osm.ts mentions 'vendor' — check it is only a comment:"
  grep -n 'vendor' src/api/routes/osm.ts | sed 's/^/    /'
else
  echo "  src/api/routes/osm.ts: no mention of vendors"
fi

say "5 · building and deploying"
exec ./wire.sh

#!/usr/bin/env bash
# apply-fix.sh — the upload fix AND the clear button, in one deploy.
#
#   ./apply-fix.sh
#
# Run from ~/vendorsourcing, with osm-routes.ts and Queue.tsx in ~/Downloads.
# Replaces fix-upload.sh; safe to run even if you already ran that.
#
# TWO THINGS
#
# 1. The upload died at 128,000 rows of Germany. Hard length caps —
#    .max(60) on phone, .max(300) on name — threw a ZodError, which with
#    nothing mapping it to a status became a 500 and took all 2,000 rows of
#    that chunk with it. Those caps were about not accepting a megabyte in a
#    column, not about the data: an OSM phone tag holding three numbers is
#    perfectly ordinary. Fields are clipped now, not refused. Repeats of one
#    osm_id inside a chunk are collapsed too, and a rejection answers 400
#    naming the field instead of 500 naming nothing.
#
# 2. There was no way to empty the queue from the frontend. The endpoint
#    existed; I never put a button on it. Now the upload card has one, behind
#    a confirm step, and it removes only what has not been read — rows
#    already visited stay, so a re-upload never crawls the same site twice.
#
# Nothing is deployed unless both files check out and the build passes.

set -uo pipefail

DL="${HOME}/Downloads"
BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }
[ -x ./wire.sh ] || { echo "wire.sh not here — it does the build and deploy"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · files"
missing=0
for f in osm-routes.ts Queue.tsx; do
  if [ -f "$DL/$f" ]; then printf '  \033[32m✓\033[0m %s\n' "$f"
  else printf '  \033[31m•\033[0m %s — not in %s\n' "$f" "$DL"; missing=1; fi
done
[ "$missing" = 1 ] && { echo; echo "Download both first. Nothing changed."; exit 1; }

say "2 · the failure, for the record"
ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE' || echo "  (could not reach the box — carrying on)"
set -uo pipefail
sudo journalctl -u vendorsourcing-api --since '-3 hours' --no-pager 2>/dev/null \
  | grep -E '"level":(50|60)|"statusCode":(4[0-9][0-9]|5[0-9][0-9])' \
  | tail -12 \
  | python3 -c '
import sys, json
seen = False
for line in sys.stdin:
    seen = True
    i = line.find("{")
    if i < 0:
        print("   ", line.rstrip()[:300]); continue
    try:
        d = json.loads(line[i:])
    except Exception:
        print("   ", line.rstrip()[:300]); continue
    code = (d.get("res") or {}).get("statusCode")
    err  = d.get("err") or {}
    out  = "    "
    if code: out += f"HTTP {code}  "
    if d.get("level") == 50: out += "ERROR  "
    out += str(d.get("msg") or "")[:160]
    print(out)
    for k in ("type", "message"):
        if err.get(k): print(f"        {k}: {str(err[k])[:400]}")
if not seen:
    print("    (no errors in the journal — it may have rotated past them)")
'
REMOTE

say "3 · putting the files in place"
cp -n src/api/routes/osm.ts     src/api/routes/osm.ts.bak-fix     2>/dev/null || true
cp -n web/src/screens/Queue.tsx web/src/screens/Queue.tsx.bak-fix 2>/dev/null || true
cp "$DL/osm-routes.ts" src/api/routes/osm.ts      && echo "  src/api/routes/osm.ts"
cp "$DL/Queue.tsx"     web/src/screens/Queue.tsx  && echo "  web/src/screens/Queue.tsx"

say "4 · checking what actually went in"
# Checked against the uploadBody block only. A blanket grep for .max() also
# hits the comment explaining the bug and the cap on the search string, which
# is a real limit on a query and nothing to do with row data — that is how
# my first version of this guard failed against its own file.
if ! python3 - <<'PY'
import re, sys
s = open('src/api/routes/osm.ts', encoding='utf-8').read()

m = re.search(r'const uploadBody = z\.object\(\{.*?\n\}\);', s, re.S)
if not m:
    sys.exit("  ! could not find uploadBody — wrong file?")
block = m.group(0)

caps = [c for c in re.findall(r'\.max\(([^)]*)\)', block) if '5_000' not in c]
if caps:
    sys.exit("  ! per-field length caps still present: " + ", ".join(caps))

fields = sorted(set(re.findall(r'(\w+):\s*clip\(', block)))
print("  clipped, not refused: " + ", ".join(fields))

for needle, label in [
    ('safeParse',  'a rejection answers 400 naming the field'),
    ('byId.set',   'repeats within a chunk are collapsed'),
]:
    if needle not in s:
        sys.exit(f"  ! {label}: missing")
    print("  " + label)
PY
then
  echo "  restoring the previous files"
  cp src/api/routes/osm.ts.bak-fix     src/api/routes/osm.ts     2>/dev/null || true
  cp web/src/screens/Queue.tsx.bak-fix web/src/screens/Queue.tsx 2>/dev/null || true
  exit 1
fi

if grep -q 'clearQueue' web/src/screens/Queue.tsx \
   && grep -q 'confirmClear' web/src/screens/Queue.tsx; then
  echo "  the clear button is wired, behind a confirm"
else
  echo "  ! Queue.tsx has no clear button — wrong file?"
  cp web/src/screens/Queue.tsx.bak-fix web/src/screens/Queue.tsx 2>/dev/null || true
  exit 1
fi

say "5 · building and deploying"
exec ./wire.sh

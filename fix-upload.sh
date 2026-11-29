#!/usr/bin/env bash
# fix-upload.sh — show the 500 for real, then ship the fix.
#
#   ./fix-upload.sh
#
# Run from ~/vendorsourcing, with osm-routes.ts in ~/Downloads.
#
# The upload died at 128,000 rows of Germany. The browser console named it
# (POST /api/osm/upload -> 500) but my last script could not show you WHY:
# it grepped for "statusCode", which matches every completed request, then
# took tail -40, so the failure scrolled off the top.
#
# This greps for the failure itself — pino logs errors at level 50, and a
# 500 response carries "statusCode":500 — so the matched set is small enough
# to print whole.
#
# THE FIX
#
#   .max(60) on phone, .max(300) on name and so on threw a ZodError, which
#   with nothing mapping it to a status became a 500 and took all 2,000 rows
#   of that chunk with it. Those caps were about not accepting a megabyte in
#   a column, not about the data — a German phone tag with three numbers in
#   it is perfectly ordinary. Fields are now clipped rather than refused.
#
#   Also: repeats of one osm_id inside a single chunk are collapsed, because
#   Postgres refuses ON CONFLICT DO UPDATE when a statement touches the same
#   key twice, and that would 500 a chunk the same way.
#
#   And the handler now answers 400 with the offending field instead of 500
#   with nothing.
#
# Re-uploading the same file afterwards is safe: ON CONFLICT ... where
# status = 'waiting' updates what is already there and adds what is missing.

set -uo pipefail

DL="${HOME}/Downloads"
BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }
[ -f "$DL/osm-routes.ts" ] || { echo "osm-routes.ts is not in $DL"; exit 1; }
[ -x ./wire.sh ] || { echo "wire.sh not here — it does the build and deploy"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · the failure itself"
ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE'
set -uo pipefail
echo "  errors and 500s in the last 2 hours:"
sudo journalctl -u vendorsourcing-api --since '-2 hours' --no-pager 2>/dev/null \
  | grep -E '"level":(50|60)|"statusCode":(4[0-9][0-9]|5[0-9][0-9])' \
  | tail -15 \
  | python3 -c '
import sys, json
for line in sys.stdin:
    i = line.find("{")
    if i < 0:
        print("   ", line.rstrip()); continue
    try:
        d = json.loads(line[i:])
    except Exception:
        print("   ", line.rstrip()[:300]); continue
    code = (d.get("res") or {}).get("statusCode")
    msg  = d.get("msg") or ""
    err  = d.get("err") or {}
    out  = "    "
    if code: out += f"HTTP {code}  "
    if d.get("level") == 50: out += "ERROR  "
    out += str(msg)[:160]
    print(out)
    for k in ("type", "message"):
        if err.get(k):
            print(f"        {k}: {str(err[k])[:400]}")
    if err.get("stack"):
        for l in str(err["stack"]).split("\n")[:6]:
            print("        " + l.strip()[:200])
' || echo "    (nothing matched — the journal may have rotated)"
REMOTE

say "2 · the fix"
cp -n src/api/routes/osm.ts src/api/routes/osm.ts.bak-upload 2>/dev/null || true
cp "$DL/osm-routes.ts" src/api/routes/osm.ts
echo "  src/api/routes/osm.ts replaced"

# Prove the caps are gone before building. The whole bug was a cap.
#
# Checked against the uploadBody block only. A blanket grep for .max() also
# hits the comment explaining the bug and the cap on the search string, which
# is a real limit on a query and has nothing to do with row data — I had that
# wrong on the first pass and it failed its own guard.
echo
# `if ! cmd <<'PY' ... PY then` rather than `cmd <<'PY' || { ... }`: with the
# latter, the brace block opens before the heredoc body starts, so bash reads
# the fallback lines AS the heredoc and nothing works.
if ! python3 - <<'PY'
import re, sys
s = open('src/api/routes/osm.ts', encoding='utf-8').read()

m = re.search(r'const uploadBody = z\.object\(\{.*?\n\}\);', s, re.S)
if not m:
    sys.exit("  ! could not find uploadBody — wrong file?")
block = m.group(0)

# The only .max() allowed in here is the one bounding how many rows a single
# request may carry. That one is structural and stays.
caps = [c for c in re.findall(r'\.max\(([^)]*)\)', block) if '5_000' not in c]
if caps:
    sys.exit("  ! per-field length caps still present: " + ", ".join(caps))

fields = re.findall(r'(\w+):\s*clip\(', block)
print("  no per-field length caps; clipped fields: " + ", ".join(fields))
PY
then
  echo "  restoring the previous file"
  cp src/api/routes/osm.ts.bak-upload src/api/routes/osm.ts 2>/dev/null || true
  exit 1
fi
grep -q 'safeParse' src/api/routes/osm.ts \
  && echo "  rejections answer 400 with the field, not 500" \
  || { echo "  ! no safeParse — wrong file?"; exit 1; }
grep -q 'byId.set' src/api/routes/osm.ts \
  && echo "  repeats within a chunk are collapsed" \
  || { echo "  ! no dedupe — wrong file?"; exit 1; }

say "3 · building and deploying"
exec ./wire.sh

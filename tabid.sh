#!/usr/bin/env bash
# tabid.sh — add 'queue' to the TabId union, then deploy.
#
#   ./tabid.sh
#
# Run from ~/vendorsourcing.
#
# apply-queue.sh step 4 was anchored on the bare string 'search', which appears
# more than once in route.ts — so it correctly refused to guess which one, said
# so, and skipped. That warning is the error you are now seeing: the nav entry
# and the screen are both in place, but the union they key off never learned
# about the new tab.
#
# This finds wherever TabId is actually declared rather than assuming route.ts,
# and edits the type alias itself.

set -uo pipefail

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · finding TabId"
python3 - <<'PY' || exit 1
import os, re, sys

hits = []
for root, dirs, files in os.walk('web/src'):
    dirs[:] = [d for d in dirs if d != 'node_modules']
    for f in files:
        if not f.endswith(('.ts', '.tsx')):
            continue
        p = os.path.join(root, f)
        s = open(p).read()
        if re.search(r'\btype\s+TabId\s*=', s):
            hits.append((p, s))

if not hits:
    sys.exit("  ! no `type TabId =` found under web/src — add 'queue' by hand")

changed = False
for p, s in hits:
    m = re.search(r"(\btype\s+TabId\s*=\s*)([^;]+);", s)
    if not m:
        print("  ? %s declares TabId but not as a simple alias — skipped" % p)
        continue

    body = m.group(2)
    print("  %s" % p)
    print("    now: %s" % ' '.join(body.split()))

    if "'queue'" in body or '"queue"' in body:
        print("    already has 'queue'")
        continue

    # Only safe to extend a union of string literals. If TabId is derived from
    # something else (typeof TABS[number] and the like), appending a member
    # here would widen the type without adding the tab anywhere real.
    if not re.search(r"""['"][a-z]+['"]""", body):
        print("    ! not a literal union — add 'queue' to its source by hand")
        continue

    new = body.rstrip() + " | 'queue'"
    s = s[:m.start(2)] + new + s[m.end(2):]
    open(p, 'w').write(s)
    print("    new: %s" % ' '.join(new.split()))
    changed = True

if not changed:
    print("\n  nothing to change")
PY

say "2 · apply-queue.sh"
# Replace the step that could not work with a plain check, so a re-run reports
# instead of trying the same ambiguous anchor again.
python3 - <<'PY'
old = """edit web/src/lib/route.ts \\
  "'search'" "'search' | 'queue'" \\
  "route.ts — TabId"
"""
new = """# Was an edit() anchored on the bare string 'search', which is not unique in
# that file. tabid.sh edits the type alias itself; here we only report.
if grep -rq "'queue'" web/src/lib/route.ts 2>/dev/null; then
  good "route.ts — TabId (already done)"
else
  warn "route.ts — TabId, add 'queue' to the union by hand"
fi
"""
s = open('apply-queue.sh').read()
if new.strip() in s:
    print("  already patched")
elif old in s:
    open('apply-queue.sh', 'w').write(s.replace(old, new, 1))
    print("  ambiguous edit replaced with a check")
else:
    print("  ! could not find that edit — harmless, it was a no-op anyway")
PY

say "3 · deploying"
exec ./apply-queue.sh --deploy

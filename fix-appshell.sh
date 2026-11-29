#!/usr/bin/env bash
# fix-appshell.sh — repair the mangled lucide import, then deploy.
#
#   ./fix-appshell.sh
#
# Run from ~/vendorsourcing. Does three things:
#
#   1. Restores AppShell.tsx from the .bak apply-queue.sh left, then re-applies
#      both of its edits properly — parsing the import rather than guessing at
#      its shape, so it works whether it is on one line or twelve.
#   2. Patches apply-queue.sh so that edit can never be made again. It was
#      wrong, and leaving it in place means the next run breaks the same file.
#   3. Runs ./apply-queue.sh --deploy.
#
# Safe to run twice. If it cannot find what it expects it stops and says what
# to do by hand rather than writing something approximate into your source.

set -uo pipefail

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }
[ -f apply-queue.sh ] || { echo "apply-queue.sh not here — are you in ~/vendorsourcing?"; exit 1; }

F=web/src/components/AppShell.tsx
[ -f "$F" ] || { echo "missing $F"; exit 1; }

printf '\n\033[1m1 · AppShell.tsx\033[0m\n'

# The .bak is the file as it was before apply-queue.sh touched it, so this
# throws away both of the earlier edits — the broken import and the nav entry
# that went in fine. Both are re-applied below.
if [ -f "$F.bak" ]; then
  cp "$F.bak" "$F"
  echo "  restored from $F.bak"
fi

python3 - "$F" <<'PY' || exit 1
import re, sys
p = sys.argv[1]
s = open(p).read()

# ── the icon import ───────────────────────────────────────────────
# Matched as a whole statement and rebuilt from its member list. Prefixing a
# string onto the closing brace is what broke it the first time; this cannot
# care how the import is wrapped.
# [^{}] rather than [\s\S] on purpose: a lazy any-character group will happily
# start at an EARLIER import and swallow everything up to this one's `from`,
# which rewrites a statement that was never ours to touch. Barring braces
# confines the match to a single import.
m = re.search(r"import\s*\{([^{}]*?)\}\s*from\s*(['\"])lucide-react\2\s*;", s)
if not m:
    sys.exit("  ! no lucide-react import found — add ListChecks by hand")

inner = m.group(1)
names = [n.strip() for n in inner.split(',') if n.strip()]
if 'ListChecks' in names:
    print("  icon import already has ListChecks")
else:
    names.append('ListChecks')

# Keep the file's own formatting. A one-line import stays one line.
if '\n' in inner:
    body = '\n' + ''.join('  %s,\n' % n for n in names)
else:
    body = ' ' + ', '.join(names) + ' '

s = s[:m.start()] + "import {" + body + "} from 'lucide-react';" + s[m.end():]
print("  icon import rebuilt with %d names" % len(names))

# ── the nav entry ─────────────────────────────────────────────────
if "id: 'queue'" in s:
    print("  nav entry already there")
else:
    anchor = "{ id: 'search',"
    n = s.count(anchor)
    if n != 1:
        sys.exit("  ! nav anchor found %d times — add the Queue entry by hand" % n)
    s = s.replace(anchor,
        "{ id: 'queue', label: 'Queue', Icon: ListChecks,\n"
        "        hint: 'Sites waiting to be read' },\n"
        "      { id: 'search',", 1)
    print("  nav entry added before Sourcing")

open(p, 'w').write(s)
PY

printf '\n\033[1m2 · apply-queue.sh\033[0m\n'

# Replace the bad edit with a plain check. A re-run now reports on that import
# instead of rewriting it.
python3 - <<'PY'
old = """edit web/src/components/AppShell.tsx \\
  "from 'lucide-react';" "ListChecks } from 'lucide-react';" \\
  "AppShell — icon import"
"""
new = """# Was an edit(), anchored on "from 'lucide-react';" — which lands on the
# closing brace of a multi-line import and produces "} ListChecks } from".
# fix-appshell.sh does this properly; here we only report.
if grep -q 'ListChecks' web/src/components/AppShell.tsx; then
  good "AppShell — icon import (already done)"
else
  warn "AppShell — icon import, add ListChecks to the lucide import by hand"
fi
"""
s = open('apply-queue.sh').read()
if new.strip() in s:
    print("  already patched")
elif old in s:
    open('apply-queue.sh', 'w').write(s.replace(old, new, 1))
    print("  bad edit replaced with a check")
else:
    print("  ! could not find the bad edit — if you re-run apply-queue.sh,")
    print("    watch that it does not touch the lucide import again")
PY

printf '\n\033[1m3 · the import, as it now reads\033[0m\n'
sed -n '1,14p' "$F" | sed 's/^/  /'

printf '\n\033[1m4 · deploying\033[0m\n'
exec ./apply-queue.sh --deploy

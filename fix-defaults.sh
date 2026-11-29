#!/usr/bin/env bash
# fix-defaults.sh — make crawlDefaults reachable from worker/index.ts, then
# hand back to wire.sh to build and deploy.
#
#   ./fix-defaults.sh
#
# Run from ~/vendorsourcing.
#
# `Cannot find name 'crawlDefaults'` — WIRING.md claimed it was already
# imported in that file. It is not. Rather than assume where it lives, this
# searches src/ for its definition, exports it if it is module-private, and
# adds it to the right import.
#
# If it cannot find a definition it prints the existing runCrawl call site and
# stops, because the options that call passes are then the only reliable guide
# and I would be guessing again.

set -uo pipefail

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }
[ -f src/worker/index.ts ] || { echo "missing src/worker/index.ts"; exit 1; }

python3 - <<'PY'
import os, re, sys

TARGET = 'src/worker/index.ts'

# ── find the definition ───────────────────────────────────────────
hits = []
for root, dirs, files in os.walk('src'):
    dirs[:] = [d for d in dirs if d != 'node_modules']
    for f in files:
        if not f.endswith('.ts'):
            continue
        p = os.path.join(root, f)
        s = open(p, encoding='utf-8').read()
        m = re.search(r'^(export\s+)?(?:async\s+)?(?:function|const|let)\s+crawlDefaults\b',
                      s, re.M)
        if m:
            hits.append((p, bool(m.group(1)), m.start()))

if not hits:
    print("  ! no definition of crawlDefaults found under src/\n")
    # Show how runCrawl is actually called, since its options are then the
    # only reliable guide. Line-based: a character window around the first
    # regex match lands on the import statement and shows nothing useful.
    lines = open(TARGET, encoding='utf-8').read().split('\n')
    calls = [i for i, l in enumerate(lines)
             if re.search(r'\brunCrawl\s*\(', l) and not l.lstrip().startswith('import')]
    if not calls:
        print("  and no runCrawl call either — paste src/worker/index.ts")
    else:
        print("  How runCrawl is called in %s:\n" % TARGET)
        for i in calls:
            lo, hi = max(0, i - 8), min(len(lines), i + 9)
            for n in range(lo, hi):
                mark = '>' if n == i else ' '
                print("  %s %4d  %s" % (mark, n + 1, lines[n]))
            print()
    sys.exit(2)

path, exported, _ = hits[0]
print("  defined in %s%s" % (path, "" if exported else "  (module-private)"))
if len(hits) > 1:
    print("  ? also matched: %s" % ', '.join(p for p, _, _ in hits[1:]))

# ── export it if it is private ────────────────────────────────────
if not exported:
    s = open(path, encoding='utf-8').read()
    m = re.search(r'^((?:async\s+)?(?:function|const|let)\s+crawlDefaults\b)', s, re.M)
    s = s[:m.start(1)] + 'export ' + s[m.start(1):]
    open(path, 'w', encoding='utf-8').write(s)
    print("  + exported it")

# ── work out the import specifier from worker/index.ts ────────────
rel = os.path.relpath(path, os.path.dirname(TARGET))
spec = './' + rel if not rel.startswith('.') else rel
spec = spec.replace(os.sep, '/')
spec = re.sub(r'\.ts$', '.js', spec)
print("  import specifier: %s" % spec)

s = open(TARGET, encoding='utf-8').read()
before = s

# Already imported anywhere in the file? Then there is nothing to do.
if re.search(r'import\s*\{[^}]*\bcrawlDefaults\b[^}]*\}', s):
    print("  already imported — nothing to change")
else:
    # Prefer merging into an existing import from the same module.
    pat = r"import\s*\{([^}]*)\}\s*from\s*(['\"])%s\2\s*;" % re.escape(spec)
    m = re.search(pat, s)
    if m:
        names = [n.strip() for n in m.group(1).split(',') if n.strip()]
        names.append('crawlDefaults')
        multi = '\n' in m.group(1)
        if multi:
            body = '\n' + ''.join('  %s,\n' % n for n in names)
        else:
            body = ' ' + ', '.join(names) + ' '
        s = s[:m.start()] + 'import {' + body + "} from '%s';" % spec + s[m.end():]
        print("  + merged into the existing import from %s" % spec)
    else:
        # No import from that module yet: add one after the last import.
        ms = list(re.finditer(r'^import .*;$', s, re.M))
        if not ms:
            sys.exit("  ! no import statements in %s to follow" % TARGET)
        s = (s[:ms[-1].end()]
             + "\nimport { crawlDefaults } from '%s';" % spec
             + s[ms[-1].end():])
        print("  + added a new import")

if s != before:
    open(TARGET, 'w', encoding='utf-8').write(s)

print("\n  imports in %s now:" % TARGET)
for line in open(TARGET, encoding='utf-8').read().split('\n'):
    if line.startswith('import '):
        print("    " + line)
PY

rc=$?
if [ "$rc" = 2 ]; then
  echo
  echo "Paste the call site above and I will match its options exactly."
  exit 1
fi
[ "$rc" != 0 ] && { echo "failed ($rc)"; exit 1; }

printf '\n\033[1mback to wire.sh\033[0m\n'
exec ./wire.sh

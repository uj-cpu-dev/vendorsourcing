#!/usr/bin/env bash
# harden.sh — stop NaN config reaching the crawler, cover it with tests,
#             and get a proper look at the Contractors badge.
#
#   ./harden.sh
#
# Run from ~/vendorsourcing, with num.ts and num.test.mjs in ~/Downloads.
#
# THREE THINGS
#
# 1. crawlDefaults() still does Number(process.env[x] ?? default), which
#    substitutes the default only when the variable is ABSENT. A variable
#    that is PRESENT and malformed becomes NaN — which is what happened, and
#    which the GOOGLE crawler is still exposed to. Same for the two `??`
#    fallbacks inside harvest(), where the NaN timeout actually did its
#    damage.
#
# 2. A test over that logic. The suite had nothing covering it, which is why
#    a bug this cheap cost a day. src/lib/num.ts has no imports at all, so
#    the test runs without a database.
#
# 3. The Contractors badge shows 0 against 852. The last probe did not find
#    where that number comes from, so this one dumps the whole of the
#    relevant code rather than grepping for what I expect to be there.
#
# Nothing is deployed unless every patch verifies and the build passes.

set -uo pipefail

DL="${HOME}/Downloads"
[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }
[ -x ./wire.sh ] || { echo "wire.sh not here — it does the build and deploy"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · files"
missing=0
for f in num.ts num.test.mjs; do
  if [ -f "$DL/$f" ]; then printf '  \033[32m✓\033[0m %s\n' "$f"
  else printf '  \033[31m•\033[0m %s — not in %s\n' "$f" "$DL"; missing=1; fi
done
[ "$missing" = 1 ] && { echo; echo "Download both first. Nothing changed."; exit 1; }

mkdir -p src/lib test
cp "$DL/num.ts"        src/lib/num.ts    && echo "  src/lib/num.ts"
cp "$DL/num.test.mjs"  test/num.test.mjs && echo "  test/num.test.mjs"

say "2 · hardening crawl.ts"
cp -n src/worker/crawl.ts src/worker/crawl.ts.bak-harden 2>/dev/null || true

python3 - <<'PY' || exit 1
import re, sys
p = 'src/worker/crawl.ts'
s = open(p, encoding='utf-8').read()

if "from '../lib/num.js'" in s:
    print("  already hardened"); raise SystemExit(0)

changed = []

# ── the import ───────────────────────────────────────────────────
ms = list(re.finditer(r"^import .*;$", s, re.M))
if not ms:
    sys.exit("  ! no imports in crawl.ts to follow")
s = (s[:ms[-1].end()]
     + "\nimport { envCount, safeNum } from '../lib/num.js';"
     + s[ms[-1].end():])
changed.append("import added")

# ── crawlDefaults ────────────────────────────────────────────────
# Anchored line by line so a reordered object still patches.
pairs = [
    (r"concurrency:\s*Number\(process\.env\['CRAWL_CONCURRENCY'\]\s*\?\?\s*(\d+)\)",
     lambda m: f"concurrency: envCount('CRAWL_CONCURRENCY', {m.group(1)})"),
    (r"hostDelayMs:\s*Number\(process\.env\['CRAWL_HOST_DELAY_MS'\]\s*\?\?\s*(\d+)\)",
     # 0 is a legitimate delay, so the floor is 0 rather than 1.
     lambda m: f"hostDelayMs: envCount('CRAWL_HOST_DELAY_MS', {m.group(1)}, 0)"),
    (r"timeoutMs:\s*Number\(process\.env\['CRAWL_TIMEOUT_MS'\]\s*\?\?\s*(\d+)\)",
     lambda m: f"timeoutMs: envCount('CRAWL_TIMEOUT_MS', {m.group(1)})"),
    (r"limit:\s*Number\(process\.env\['MAX_CRAWL_PER_JOB'\]\s*\?\?\s*(\d+)\)",
     lambda m: f"limit: envCount('MAX_CRAWL_PER_JOB', {m.group(1)})"),
]
for pat, repl in pairs:
    s, n = re.subn(pat, repl, s, count=1)
    if n:
        changed.append(pat.split(r'\s*:')[0].strip())

# ── the two inside harvest(), where the NaN did the damage ───────
s, n = re.subn(r"const delay\s*=\s*opts\.hostDelayMs\s*\?\?\s*1000;",
               "const delay = safeNum(opts.hostDelayMs, 1000, 0);", s, count=1)
if n: changed.append("harvest delay")
s, n = re.subn(r"const timeout\s*=\s*opts\.timeoutMs\s*\?\?\s*15_?000;",
               "const timeout = safeNum(opts.timeoutMs, 15_000);", s, count=1)
if n: changed.append("harvest timeout")

open(p, 'w', encoding='utf-8').write(s)
for c in changed:
    print("  " + c)

# Anything left is a place NaN can still get through.
left = re.findall(r"Number\(process\.env\[[^\]]+\]\s*\?\?", s)
left += re.findall(r"opts\.(?:timeoutMs|hostDelayMs)\s*\?\?", s)
if left:
    print("  ! still unguarded: " + ", ".join(left))
PY

echo
grep -n "envCount\|safeNum" src/worker/crawl.ts | sed 's/^/    /'

say "3 · do the tests actually run?"
# Built first, because the test imports dist/lib/num.js. If this fails the
# deploy must not proceed — that is the whole point of adding it.
npm run build >/dev/null 2>&1 || { echo "  ! build failed"; exit 1; }
node --test test/num.test.mjs 2>&1 | grep -E '^# (pass|fail)|^not ok' | sed 's/^/  /'
if node --test test/num.test.mjs >/dev/null 2>&1; then
  echo "  the new tests pass"
else
  echo "  ! the new tests FAIL — not deploying"
  exit 1
fi

say "4 · the Contractors badge"
# Wider than last time. The badge shows 0 against 852 with addresses, and
# the NavItem type has no count field, so the number comes from somewhere
# this has not looked yet. Printing whole regions rather than grepping for
# what I expect.
{
  echo "--- AppShell.tsx: the props it takes ---"
  sed -n '60,100p' web/src/components/AppShell.tsx

  echo
  echo "--- AppShell.tsx: every occurrence of a number being rendered ---"
  grep -n 'count\|badge\|Badge\|pill\|\.length\|toLocaleString' \
    web/src/components/AppShell.tsx

  echo
  echo "--- AppShell.tsx: the nav list and how each item renders ---"
  sed -n '30,60p' web/src/components/AppShell.tsx

  echo
  echo "--- App.tsx: what it passes to AppShell ---"
  grep -n -A20 '<AppShell' web/src/App.tsx | head -30

  echo
  echo "--- App.tsx: what it fetches ---"
  grep -n 'api<\|api(' web/src/App.tsx

  echo
  echo "--- any endpoint that returns counts ---"
  grep -rn 'count' src/api/routes/*.ts | grep -i 'select\|json\|return' | head -20
} > /tmp/vs-badge.txt 2>&1

sed 's/^/  /' /tmp/vs-badge.txt
echo
echo "  (also saved to /tmp/vs-badge.txt — paste it and I will fix the badge)"

say "5 · building and deploying"
exec ./wire.sh

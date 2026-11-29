#!/usr/bin/env bash
# harvest.sh — what does harvest() actually take? READ ONLY, local.
#
#   ./harvest.sh
#
# Run from ~/vendorsourcing.
#
# 100 sites, 0 found, 0 failed, seven of them finishing within 14ms. That is
# not a crawl — nothing went over the network. The most likely reason is that
# I call harvest() with arguments I guessed from WIRING.md rather than from
# the function itself:
#
#     await harvest(row.website, row.host, sets, opts, () => {})
#
# This prints the real signature, how the working Google path calls it, and
# what crawlDefaults() actually returns — the three things that decide
# whether that line is right.
#
# Changes nothing.

set -uo pipefail
[ -f src/worker/crawl.ts ] || { echo "run this from ~/vendorsourcing"; exit 1; }

hr() { printf '\n\033[1m══ %s\033[0m\n' "$*"; }

hr "harvest() — signature and whatever is documented above it"
awk '/export async function harvest\(/{found=NR}
     found && NR>=found-30 && NR<=found+30 {print NR": "$0}' \
  src/worker/crawl.ts | sed 's/^/  /'

hr "how runCrawl calls harvest()"
grep -n -B6 -A10 'harvest(' src/worker/crawl.ts \
  | grep -v 'export async function harvest' | head -45 | sed 's/^/  /'

hr "loadRefSets() signature"
grep -n -A4 'export async function loadRefSets' src/worker/crawl.ts | sed 's/^/  /'

hr "crawlDefaults() — what it returns"
grep -n -A20 'crawlDefaults' src/worker/crawl.ts | head -30 | sed 's/^/  /'

hr "the CrawlOptions type"
grep -n -A22 'interface CrawlOptions\|type CrawlOptions' src/worker/crawl.ts \
  | head -30 | sed 's/^/  /'

hr "what runCrawl passes into harvest, in full"
# The call site in the path that demonstrably works is the specification.
python3 - <<'PY'
import re
s = open('src/worker/crawl.ts', encoding='utf-8').read()
for m in re.finditer(r'harvest\s*\(', s):
    start = s.rfind('\n', 0, m.start()) + 1
    depth, i = 0, m.end() - 1
    while i < len(s):
        if s[i] == '(': depth += 1
        elif s[i] == ')':
            depth -= 1
            if depth == 0: break
        i += 1
    line = s[:start].count('\n') + 1
    print(f"  line {line}:")
    for l in s[start:i+1].split('\n'):
        print("    " + l)
    print()
PY

hr "crawl settings in .env on this machine (values only, no secrets)"
if [ -f .env ]; then
  grep -E '^(CRAWL_|MAX_CRAWL|HOST_DELAY|USER_AGENT)' .env | sed 's/^/  /' \
    || echo "  (none of the CRAWL_* vars are set here)"
else
  echo "  no local .env — the box has its own"
fi

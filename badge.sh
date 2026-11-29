#!/usr/bin/env bash
# badge.sh — where does the sidebar "0" next to Contractors come from?
# READ ONLY. Local files only, no ssh, no database.
#
#   ./badge.sh
#
# Run from ~/vendorsourcing.
#
# The page says 852 and the tiles say REPLIED 0, so the likeliest answer is
# that the badge was never a contractor count — it is replied, or unread, or
# needs-attention, and 0 is correct. This prints the wiring so we can tell
# which, instead of me guessing a third time today.

set -uo pipefail
[ -d web/src ] || { echo "run this from ~/vendorsourcing"; exit 1; }

hr() { printf '\n\033[1m══ %s\033[0m\n' "$*"; }

hr "the NavItem type and the nav list"
sed -n '30,70p' web/src/components/AppShell.tsx | sed 's/^/  /'

hr "anything called badge / count in AppShell"
grep -n -i 'badge\|count\|unread\|pill' web/src/components/AppShell.tsx \
  | head -30 | sed 's/^/  /'

hr "how AppShell is rendered in App.tsx"
grep -n -A14 '<AppShell' web/src/App.tsx | head -40 | sed 's/^/  /'

hr "what App.tsx fetches"
grep -n 'api<\|api(\|useEffect\|useQuery' web/src/App.tsx | head -25 | sed 's/^/  /'

hr "anything that looks like a counts endpoint"
grep -rn 'counts\|summary\|overview' web/src/api.ts web/src/lib/*.ts 2>/dev/null \
  | head -15 | sed 's/^/  /'
echo
echo "  api route files:"
ls -1 src/api/routes/ | sed 's/^/    /'

hr "server side: anything returning a count for the nav"
grep -rn 'replied\|unread\|needs_attention\|nav' src/api/routes/*.ts 2>/dev/null \
  | head -20 | sed 's/^/  /'

hr "the status values a contractor can have"
grep -rn "'replied'\|'emailed'\|'not_interested'\|status" src/api/routes/vendors.ts \
  2>/dev/null | head -15 | sed 's/^/  /'

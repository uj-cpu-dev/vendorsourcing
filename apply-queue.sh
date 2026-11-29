#!/usr/bin/env bash
# apply-queue.sh — make the six wiring edits, then deploy.
#
#   ./apply-queue.sh          make the edits, show a diff, change nothing else
#   ./apply-queue.sh --deploy edits, build check, rsync, remote deploy
#
# Run from ~/vendorsourcing after extracting osm-queue.tgz.
#
# Every edit is anchored on exact existing text. If an anchor isn't found the
# script says so and skips that one rather than writing something approximate
# into your source — a half-applied patch is worse than none.
#
# Nothing is overwritten blind: a .bak of every touched file is kept.

set -uo pipefail

DEPLOY=no
[ "${1:-}" = "--deploy" ] && DEPLOY=yes

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

ok=0; miss=0
say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
good() { printf '  \033[32m✓\033[0m %s\n' "$*"; ok=$((ok+1)); }
warn() { printf '  \033[33m•\033[0m %s\n' "$*"; miss=$((miss+1)); }

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }
for f in src/api/routes/osm.ts src/worker/osm.ts web/src/screens/Queue.tsx \
         db/migrations/034_osm_queue.sql; do
  [ -f "$f" ] || { echo "missing $f — extract osm-queue.tgz first"; exit 1; }
done

# edit <file> <anchor> <replacement>
# Applies only if the anchor appears exactly once and the replacement is not
# already present. Both guards matter: zero matches means the file moved on,
# two means we'd be picking one arbitrarily.
edit() {
  local file="$1" anchor="$2" repl="$3" label="$4"
  [ -f "$file" ] || { warn "$label — $file not found"; return; }
  if grep -qF -- "$repl" "$file"; then good "$label (already done)"; return; fi
  local n; n=$(grep -cF -- "$anchor" "$file")
  if [ "$n" -ne 1 ]; then warn "$label — anchor found $n times, do by hand"; return; fi
  cp -n "$file" "$file.bak" 2>/dev/null || true
  python3 - "$file" "$anchor" "$repl" <<'PY'
import sys
p, a, r = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(p).read()
open(p, 'w').write(s.replace(a, r, 1))
PY
  good "$label"
}

say "1 · exporting harvest() and loadRefSets()"
edit src/worker/crawl.ts \
  "async function loadRefSets(" "export async function loadRefSets(" \
  "crawl.ts — export loadRefSets"
edit src/worker/crawl.ts \
  "async function harvest(" "export async function harvest(" \
  "crawl.ts — export harvest"

say "2 · registering the routes"
edit src/api/index.ts \
  "import noteRoutes from './routes/notes.js';" \
  "import noteRoutes from './routes/notes.js';
import osmRoutes from './routes/osm.js';" \
  "index.ts — import"
edit src/api/index.ts \
  "await app.register(noteRoutes);" \
  "await app.register(noteRoutes);
  await app.register(osmRoutes);" \
  "index.ts — register"

say "3 · draining the queue when idle"
edit src/worker/index.ts \
  "import { runCrawl } from './crawl.js';" \
  "import { runCrawl } from './crawl.js';
import { runOsmCrawl, pendingOsmOrgs } from './osm.js';" \
  "worker — import"
edit src/worker/index.ts \
  "  return backlog.length > 0;" \
  "  // Sites released from the harvest queue. Same deal as the backlog above:
  // no Google call, so it is pure upside and should never wait for someone
  // to notice. Only ever has work when the Run button has released some.
  const osm = await pendingOsmOrgs();
  for (const o of osm) {
    if (stopping) break;
    log(\`osm queue: \${o.n} sites for org \${o.org_id.slice(0, 8)}\`);
    await beat('crawling', undefined, \`\${o.n} sites from the queue\`);
    for (;;) {
      if (stopping) break;
      const r = await runOsmCrawl({ ...crawlDefaults(), orgId: o.org_id,
                                    log: (m) => log(\`  osm \${m}\`) });
      if (r.sitesCrawled === 0) break;
      log(\`  osm batch — \${r.sitesCrawled} sites, \${r.withEmail} found, \`
        + \`\${r.vendorsCreated} new contractors, \${r.failed} failed\`);
    }
  }

  return backlog.length > 0 || osm.length > 0;" \
  "worker — drain loop"

say "4 · the tab id"
# TabId lives in route.ts but the exact union text varies — try the common
# shape, and say so plainly if it doesn't match.
# Was an edit() anchored on the bare string 'search', which is not unique in
# that file. tabid.sh edits the type alias itself; here we only report.
if grep -rq "'queue'" web/src/lib/route.ts 2>/dev/null; then
  good "route.ts — TabId (already done)"
else
  warn "route.ts — TabId, add 'queue' to the union by hand"
fi

say "5 · the nav item"
# Was an edit(), anchored on "from 'lucide-react';" — which lands on the
# closing brace of a multi-line import and produces "} ListChecks } from".
# fix-appshell.sh does this properly; here we only report.
if grep -q 'ListChecks' web/src/components/AppShell.tsx; then
  good "AppShell — icon import (already done)"
else
  warn "AppShell — icon import, add ListChecks to the lucide import by hand"
fi
edit web/src/components/AppShell.tsx \
  "{ id: 'search'," \
  "{ id: 'queue', label: 'Queue', Icon: ListChecks,
        hint: 'Sites waiting to be read' },
      { id: 'search'," \
  "AppShell — nav entry"

say "6 · showing the screen"
edit web/src/App.tsx \
  "import News from './screens/News';" \
  "import News from './screens/News';
import Queue from './screens/Queue';" \
  "App.tsx — import"
edit web/src/App.tsx \
  "    search:   'Sourcing'," \
  "    search:   'Sourcing',
    queue:    'Queue'," \
  "App.tsx — page title"
edit web/src/App.tsx \
  "{tab === 'news'     && <News />}" \
  "{tab === 'news'     && <News />}
      {tab === 'queue'    && <Queue />}" \
  "App.tsx — render"

say "result"
printf '  %s applied, %s need a hand\n' "$ok" "$miss"
[ "$miss" -gt 0 ] && printf '  WIRING.md has the exact text for those.\n'

say "what changed"
git diff --stat 2>/dev/null || ls -la ./*.bak src/**/*.bak web/src/**/*.bak 2>/dev/null

if [ "$DEPLOY" != yes ]; then
  cat <<'EOF'

── not deployed ──
  Check the diff, fix anything flagged above, then:
    ./apply-queue.sh --deploy

  To undo: every touched file has a .bak beside it.
EOF
  exit 0
fi

# ── build before shipping ─────────────────────────────────────────
# A type error found here costs a minute. Found after rsync, it costs a
# broken deploy on a box you can only reach three days a week.
say "building locally first"
npm run build || { echo "build failed — nothing was sent"; exit 1; }
( cd web && npm run build ) || { echo "web build failed — nothing was sent"; exit 1; }

say "sending"
rsync -av --delete --exclude '.env' --exclude 'node_modules' --exclude 'dist' \
  -e "ssh -4 -i $KEY" \
  web db src test infra docs package.json package-lock.json \
  "$BOX:/opt/vendorsourcing/"

say "deploying"
ssh -4 -i "$KEY" "$BOX" 'cd /opt/vendorsourcing && ./infra/scripts/deploy.sh'

say "done"
echo "  Open the app — there should be a Queue tab."

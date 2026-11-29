#!/usr/bin/env bash
# web-deps.sh — install the web workspace's dependencies, then deploy.
#
#   ./web-deps.sh
#
# Run from ~/vendorsourcing.
#
# `Cannot find type definition file for 'vite/client'` is not a code problem.
# web/tsconfig.json asks for vite's bundled types, and they come from vite
# itself — so the message means vite is not installed where this tsconfig can
# see it. Nothing to do with the Queue work; it was simply hidden behind the
# syntax errors, which stop the build earlier.
#
# Reports what it finds before changing anything, then installs only if the
# package really is absent.

set -uo pipefail

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }
[ -d web ] || { echo "no web/ directory here"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · where vite actually is"
found=no
for p in web/node_modules/vite/package.json node_modules/vite/package.json; do
  if [ -f "$p" ]; then
    printf '  \033[32m✓\033[0m %s (%s)\n' "$p" \
      "$(node -p "require('./$p').version" 2>/dev/null || echo '?')"
    found=yes
  else
    printf '  \033[33m•\033[0m %s — not there\n' "$p"
  fi
done

# The types are resolved relative to web/tsconfig.json, so a vite hoisted to
# the root usually still works. Only a total absence is fatal.
if [ "$found" = yes ] && [ -d web/node_modules ]; then
  say "vite is present — skipping install"
else
  say "2 · installing web dependencies"
  if [ -f web/package-lock.json ]; then
    echo "  web/package-lock.json found — using npm ci"
    ( cd web && npm ci ) || {
      echo "  npm ci failed, falling back to npm install"
      ( cd web && npm install ); } || { echo "install failed"; exit 1; }
  else
    echo "  no lockfile in web/ — using npm install"
    ( cd web && npm install ) || { echo "install failed"; exit 1; }
  fi
fi

# tsc -b caches what it built. After a dependency changes, a stale cache can
# keep reporting a resolution failure that is no longer true.
say "3 · clearing the incremental build cache"
rm -fv web/tsconfig.tsbuildinfo web/tsconfig.*.tsbuildinfo \
       web/node_modules/.tmp/*.tsbuildinfo 2>/dev/null
echo "  done"

say "4 · deploying"
exec ./apply-queue.sh --deploy

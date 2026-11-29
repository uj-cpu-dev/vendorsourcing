#!/usr/bin/env bash
# =============================================================================
# One command. Idempotent. Verifies itself. Rolls back if the API doesn't
# come up healthy.
#
#   ./infra/scripts/deploy.sh
#
# Replaces the hand-run sequence of npm ci / build / migrate / restart / curl,
# every step of which was somewhere config could drift between environments.
# If this exits 0, the API is serving. If it exits non-zero, it says why and
# the previous build is still running.
# =============================================================================
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1

step() { printf '\n\033[1m==> %s\033[0m\n' "$1"; }
ok()   { printf '  \033[32mOK\033[0m    %s\n' "$1"; }
die()  { printf '  \033[31mFAIL\033[0m  %s\n\n' "$1"; exit 1; }

# ---------------------------------------------------------------- preconditions
step "checking configuration before touching anything"

[ -f .env ] || die ".env not found in $(pwd)"

# bash and systemd disagree about .env; check the bash side here, and the
# systemd side is covered because the API reads the same file through zod.
if ! ENVERR=$(bash -c 'set -a; . ./.env' 2>&1 >/dev/null) || [ -n "$ENVERR" ]; then
  printf '  %s\n' "$ENVERR"
  die ".env does not parse. Quote any value containing ( ) ; or spaces — bash
        stops at the first syntax error and silently leaves everything BELOW
        it unset."
fi
ok ".env parses"

set -a; . ./.env; set +a

# The failure that cost an hour on Day 2: a base64 password inside a URL.
for var in DATABASE_URL APP_DATABASE_URL; do
  creds="${!var}"; creds="${creds#*://}"; creds="${creds%@*}"
  case "${creds#*:}" in
    *[+/=]*) die "$var password contains + / or = which must be percent-encoded.
        Fix both sides together:
          PW=\$(openssl rand -hex 32)
          docker compose exec -T db psql -U \$POSTGRES_USER -d vendorsourcing \\
            -c \"alter role <role> with password '\$PW';\"
          sed -i \"s|^$var=.*|$var=postgres://<role>:\$PW@127.0.0.1:5432/vendorsourcing|\" .env" ;;
  esac
done
ok "connection URLs are URL-safe"

docker compose ps --format '{{.State}}' db 2>/dev/null | grep -q running \
  || die "database container is not running — 'docker compose up -d' first"
ok "database is up"

# --------------------------------------------------------------------- build
step "installing dependencies"
if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund >/tmp/vs-npm.log 2>&1 || { tail -20 /tmp/vs-npm.log; die "npm ci failed"; }
else
  npm install --no-audit --no-fund >/tmp/vs-npm.log 2>&1 || { tail -20 /tmp/vs-npm.log; die "npm install failed"; }
fi
ok "dependencies installed"

step "building"
# Keep the previous build so a failed deploy can be rolled back.
[ -d dist ] && rm -rf dist.prev && cp -r dist dist.prev
npm run build >/tmp/vs-build.log 2>&1 || { tail -20 /tmp/vs-build.log; die "typescript build failed"; }
[ -f dist/api/index.js ] || die "build produced no dist/api/index.js"
ok "built"

# ----------------------------------------------------------------- frontend
# Built before the migrations so a broken UI build fails the deploy without
# having touched the schema. Skipped entirely when web/ is absent, so this
# script still works on a backend-only checkout.
if [ -d web ]; then
  step "building the frontend"
  ( cd web && npm ci --no-audit --no-fund && npm run build ) >/tmp/vs-web.log 2>&1 \
    || { tail -25 /tmp/vs-web.log; die "frontend build failed"; }
  [ -f web/dist/index.html ] || die "frontend build produced no web/dist/index.html"

  sudo mkdir -p /srv/app
  # --delete so a renamed hashed asset does not linger; index.html last is not
  # needed because rsync is atomic per file and Caddy re-reads on every request.
  sudo rsync -a --delete web/dist/ /srv/app/
  sudo chown -R caddy:caddy /srv/app 2>/dev/null || true
  ok "frontend published to /srv/app ($(du -sh web/dist | cut -f1))"
fi

# ------------------------------------------------------------------ migrate
step "applying migrations"
./infra/scripts/migrate.sh 2>&1 | sed 's/^/  /' || die "migrations failed"
ok "schema up to date"

# --------------------------------------------------------------------- tests
if [ "${SKIP_TESTS:-0}" != "1" ]; then
  step "running the test suite"
  npm test >/tmp/vs-test.log 2>&1 \
    && ok "$(grep -E '^# pass' /tmp/vs-test.log | tr -d '#') assertions" \
    || { grep -E '^not ok|^# fail' /tmp/vs-test.log | head -20; die "tests failed — not deploying"; }
fi

# ------------------------------------------------------------------- restart
step "restarting the API"
sudo systemctl daemon-reload
sudo systemctl restart vendorsourcing-api || die "systemctl restart failed"

step "restarting the worker"
# Was missing entirely, so every deploy left the worker on the old
# build. The queue drain loop lives in the worker, so without this
# the Run button releases rows that nothing ever picks up.
sudo systemctl restart vendorsourcing-worker || die "worker restart failed"

# ------------------------------------------------------------------- verify
step "verifying"
HEALTH=""
for i in $(seq 1 20); do
  HEALTH=$(curl -s --max-time 3 localhost:"${PORT:-8080}"/api/health 2>/dev/null)
  case "$HEALTH" in *'"status":"ok"'*) break ;; esac
  sleep 1
done

if ! grep -q '"status":"ok"' <<< "$HEALTH"; then
  printf '  response: %s\n' "${HEALTH:-<nothing>}"
  printf '\n  last 25 log lines:\n'
  sudo journalctl -u vendorsourcing-api -n 25 --no-pager | sed 's/^/    /'
  if [ -d dist.prev ]; then
    printf '\n  rolling back to the previous build\n'
    rm -rf dist && mv dist.prev dist
    sudo systemctl restart vendorsourcing-api
  fi
  die "API did not come up healthy"
fi
ok "health: $HEALTH"

# Caddy must actually proxy /api — a working API on :8080 and a broken proxy
# look identical from inside the box, and that is exactly the gap that makes
# 'it works locally but not from my laptop'.
CADDY=$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' \
        -H "Host: ${APP_DOMAIN:-localhost}" http://127.0.0.1/api/health 2>/dev/null)
case "$CADDY" in
  200) ok "Caddy proxies /api (200)" ;;
  308|301|302) ok "Caddy redirects to HTTPS ($CADDY) — expected" ;;
  *)   printf '  \033[33mWARN\033[0m  Caddy returned %s for /api/health\n' "${CADDY:-none}"
       printf '        check: sudo journalctl -u caddy -n 20 --no-pager\n' ;;
esac

# The UI is a separate failure mode from the API: Caddy can proxy /api
# perfectly while serving a 404 at / because /srv/app is empty or unreadable.
# That exact split is what "the API works but the browser shows 404" was on
# Day 2, so check it explicitly rather than inferring it.
if [ -d web ]; then
  UI=$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' \
       -H "Host: ${APP_DOMAIN:-localhost}" http://127.0.0.1/ 2>/dev/null)
  case "$UI" in
    200|308|301|302) ok "Caddy serves the UI ($UI)" ;;
    *) printf '  \033[33mWARN\033[0m  Caddy returned %s for / — check /srv/app\n' "${UI:-none}" ;;
  esac
fi

rm -rf dist.prev
printf '\n\033[1m  Deployed.\033[0m  Test from your LAPTOP (never from this box —\n'
printf '  AWS does not hairpin, so the public IP times out from here):\n\n'
printf '    curl -i https://%s/api/health\n\n' "${APP_DOMAIN:-your-domain}"

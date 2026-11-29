#!/usr/bin/env bash
# =============================================================================
# One command, one paste, complete picture.
#
# Replaces the manual checkpoints. Run it any time — after a deploy, before a
# sweep, or when something feels off. Read-only except for a temp table; safe
# to run against production whenever you like.
#
#   ./infra/scripts/preflight.sh            # everything free
#   ./infra/scripts/preflight.sh --google   # also spends ONE Places call (~$0.035)
# =============================================================================
cd "$(dirname "$0")/../.." || exit 1

PASS=0; FAIL=0; WARN=0
ok()   { printf '  \033[32mPASS\033[0m  %-42s %s\n' "$1" "${2:-}"; PASS=$((PASS+1)); }
bad()  { printf '  \033[31mFAIL\033[0m  %-42s %s\n' "$1" "${2:-}"; FAIL=$((FAIL+1)); }
warn() { printf '  \033[33mWARN\033[0m  %-42s %s\n' "$1" "${2:-}"; WARN=$((WARN+1)); }
hdr()  { printf '\n\033[1m%s\033[0m\n' "$1"; }

# ---------------------------------------------------------------- environment
hdr "environment"

if [ ! -f .env ]; then
  bad ".env exists" "not found in $(pwd)"; echo; exit 1
fi

# The bug that cost us an hour: an unquoted value containing ( ) or ; aborts
# sourcing, and EVERY variable below that line is silently unset. Compose has
# its own parser and doesn't care, so it only breaks the shell scripts.
if ENVERR=$(bash -c 'set -a; . ./.env' 2>&1 >/dev/null) && [ -z "$ENVERR" ]; then
  ok ".env parses cleanly in bash"
else
  bad ".env parses cleanly in bash" "$(echo "$ENVERR" | head -1)"
  echo "        -> quote the offending value; everything BELOW it is unset"
fi

set -a; . ./.env 2>/dev/null; set +a

for v in POSTGRES_USER POSTGRES_PASSWORD DATABASE_URL APP_DATABASE_URL \
         GOOGLE_PLACES_API_KEY APP_DOMAIN JWT_SECRET AWS_REGION BACKUP_S3_BUCKET \
         MONTHLY_QUERY_BUDGET TEMPLATES_PER_PASS; do
  [ -n "${!v:-}" ] && ok "$v set" || bad "$v set" "empty or never reached"
done

# Check the PASSWORD only. The naive glob *[+/=]*@* matched every postgres
# URL, because the '//' in 'postgres://' satisfies it — a warning that always
# fires is worse than no warning, so this extracts the credentials properly,
# the same way deploy.sh does.
for _v in DATABASE_URL APP_DATABASE_URL; do
  _creds="${!_v}"; _creds="${_creds#*://}"; _creds="${_creds%@*}"
  case "${_creds#*:}" in
    *[+/=]*) bad "$_v password is URL-safe" "contains + / or = — regenerate with rand -hex" ;;
    *)       ok  "$_v password is URL-safe" ;;
  esac
done

[ "$(stat -c %a .env)" = "600" ] && ok ".env permissions 600" \
  || warn ".env permissions 600" "currently $(stat -c %a .env)"

# ---------------------------------------------------------------- storage
hdr "storage"

PGDEV=$(df --output=source /mnt/pgdata 2>/dev/null | tail -1)
ROOTDEV=$(df --output=source / | tail -1)
if [ -n "$PGDEV" ] && [ "$PGDEV" != "$ROOTDEV" ]; then
  ok "database on its own volume" "$PGDEV $(df -h --output=size /mnt/pgdata | tail -1 | tr -d ' ')"
else
  bad "database on its own volume" "sharing root — lost on instance rebuild"
fi

if sudo test -f /mnt/pgdata/data/PG_VERSION 2>/dev/null; then
  ok "postgres initialised in subdirectory" "/mnt/pgdata/data"
else
  bad "postgres initialised in subdirectory" "mount the SUBDIR, not the volume root (lost+found)"
fi

for M in / /mnt/pgdata; do
  U=$(df --output=pcent "$M" 2>/dev/null | tail -1 | tr -dc '0-9')
  [ -n "$U" ] && { [ "$U" -lt 80 ] && ok "disk $M under 80%" "${U}%" || bad "disk $M under 80%" "${U}%"; }
done

# ---------------------------------------------------------------- database
hdr "database"

psql_() { docker compose exec -T db psql -tAX -U "$POSTGRES_USER" -d vendorsourcing "$@" 2>/dev/null; }

if [ "$(docker compose ps --format '{{.State}}' db 2>/dev/null)" = "running" ]; then
  ok "db container running"
else
  bad "db container running" "$(docker compose ps --format '{{.State}} {{.Status}}' db 2>/dev/null)"
  echo; echo "  $PASS passed, $FAIL failed, $WARN warnings"; exit 1
fi

psql_ -c 'select 1' >/dev/null && ok "accepts connections" || bad "accepts connections"

PORTS=$(docker compose port db 5432 2>/dev/null)
case "$PORTS" in 127.0.0.1:*) ok "postgres bound to localhost only" "$PORTS" ;;
  *) bad "postgres bound to localhost only" "$PORTS — exposed!" ;; esac

MIG=$(psql_ -c 'select count(*) from schema_migrations')
[ "${MIG:-0}" -ge 10 ] && ok "migrations applied" "$MIG" || bad "migrations applied" "${MIG:-0} of 10"

ZIPS=$(psql_ -c 'select count(*) from zip_codes')
[ "${ZIPS:-0}" -ge 30000 ] && ok "zip reference loaded" "$(printf "%'d" "${ZIPS:-0}") rows" \
  || bad "zip reference loaded" "${ZIPS:-0} — run load-zips.sh"

POP=$(psql_ -c 'select count(*) from zip_codes where population is not null')
[ "${POP:-0}" -gt 0 ] && ok "population data present" "$(printf "%'d" "${POP:-0}") rows" \
  || warn "population data present" "0 — town priority is meaningless until loaded"

TRADES=$(psql_ -c 'select count(*) from trades where active')
[ "${TRADES:-0}" -ge 1 ] && ok "trades seeded" "$TRADES" || bad "trades seeded" "0"

CKSUM=$(psql_ -c 'show data_checksums')
[ "$CKSUM" = "on" ] && ok "data checksums enabled" || warn "data checksums enabled" "$CKSUM (cannot be changed post-initdb)"

if PGPASSWORD=$(printf '%s' "$APP_DATABASE_URL" | sed -n 's|.*://app:\([^@]*\)@.*|\1|p') \
   docker compose exec -T -e PGPASSWORD db psql -tAX -U app -d vendorsourcing -c 'select 1' >/dev/null 2>&1; then
  ok "app role can log in"
else
  bad "app role can log in" "alter role app with password '<APP_PASSWORD>';"
fi

# ---------------------------------------------------------------- budget
hdr "budget"

USED=$(psql_ -c "select coalesce(sum(queries_used),0) from api_usage where year_month = to_char(now(),'YYYY-MM')")
BUDGET=${MONTHLY_QUERY_BUDGET:-1000}
REMAIN=$(( BUDGET - ${USED:-0} ))
if [ "$REMAIN" -gt 0 ]; then
  ok "query budget remaining this month" "$REMAIN of $BUDGET"
else
  warn "query budget remaining this month" "0 — resets on the 1st"
fi

TT=$(psql_ -c "select count(*) from town_trades where status in ('pending','deferred')")
if [ "${TT:-0}" -gt 0 ]; then
  NEED=$(( TT * ${TEMPLATES_PER_PASS:-2} ))
  ok "queue depth" "$(printf "%'d" "$TT") town-trades = $(printf "%'d" "$NEED") queries ≈ $(( NEED / BUDGET )) months"
else
  warn "queue depth" "0 pending — add coverage first"
fi

# ---------------------------------------------------------------- web
hdr "web"

systemctl is-active --quiet caddy && ok "caddy running" || bad "caddy running"
if ss -tln 2>/dev/null | grep -q ':443 '; then
  ok "listening on 443"
elif ss -tln 2>/dev/null | grep -q ':80 '; then
  bad "listening on 443" "on :80 only — caddy is running the STOCK Caddyfile.
        'systemctl enable --now' does not restart an already-running unit:
        sudo systemctl restart caddy"
else
  bad "listening on 443"
fi
ss -tln 2>/dev/null | grep -q ':80 '  && ok "listening on 80"  || bad "listening on 80 (ACME)"

# NOTE: never curl the public hostname from the instance — AWS does not
# hairpin, so it times out even when everything is fine. Test locally.
CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://localhost 2>/dev/null)
[ -n "$CODE" ] && [ "$CODE" != "000" ] && ok "caddy answers locally" "HTTP $CODE" \
  || bad "caddy answers locally" "no response"

CERT=$(sudo find /var/lib/caddy -name '*.crt' 2>/dev/null | head -1)
[ -n "$CERT" ] && ok "TLS certificate issued" "$(basename "$CERT")" \
  || warn "TLS certificate issued" "none yet — check DNS then journalctl -u caddy"

MYIP=$(curl -4 -s --max-time 5 ifconfig.me)
DNSIP=$(dig +short "$APP_DOMAIN" @1.1.1.1 2>/dev/null | tail -1)
[ -n "$DNSIP" ] && ok "$APP_DOMAIN resolves" "$DNSIP" || bad "$APP_DOMAIN resolves" "no A record"

# ---------------------------------------------------------------- backups
hdr "backups"

if aws s3 ls "s3://${BACKUP_S3_BUCKET}/" >/dev/null 2>&1; then
  ok "backup bucket reachable" "$BACKUP_S3_BUCKET"
  LAST=$(aws s3 ls "s3://${BACKUP_S3_BUCKET}/db/" 2>/dev/null | sort | tail -1 | awk '{print $1, $4}')
  [ -n "$LAST" ] && ok "most recent dump" "$LAST" || warn "most recent dump" "none — run backup.sh"
else
  bad "backup bucket reachable" "check IAM role and BACKUP_S3_BUCKET"
fi

# ---------------------------------------------------------------- google
if [ "${1:-}" = "--google" ]; then
  hdr "google (spends one Places call, ~\$0.035)"
  R=$(curl -s -X POST 'https://places.googleapis.com/v1/places:searchText' \
      -H 'Content-Type: application/json' \
      -H "X-Goog-Api-Key: $GOOGLE_PLACES_API_KEY" \
      -H 'X-Goog-FieldMask: places.id,places.displayName,places.rating,places.userRatingCount,places.websiteUri' \
      -d '{"textQuery":"plumber in Moorhead, MN","pageSize":3}')
  if echo "$R" | grep -q '"places"'; then
    ok "places api key works" "$(echo "$R" | grep -o '"id"' | wc -l) results"
  else
    bad "places api key works" "$(echo "$R" | tr -d '\n' | head -c 160)"
    echo "        -> 'blocked'/'restricted' = API restrictions missing Places API (New)"
  fi
fi

# ----------------------------------------------------------------------------
printf '\n\033[1m  %d passed, %d failed, %d warnings\033[0m\n\n' "$PASS" "$FAIL" "$WARN"
[ "$FAIL" -eq 0 ]

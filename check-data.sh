#!/usr/bin/env bash
# check-data.sh — what is actually in the database, and is there a backup.
# READ ONLY. No writes, no restarts, no deploy.
#
#   ./check-data.sh
#
# Run from ~/vendorsourcing.

set -uo pipefail

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE'
set -uo pipefail
cd /opt/vendorsourcing || exit 1

hr() { printf '\n\033[1m══ %s\033[0m\n' "$*"; }

URL=$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2- | tr -d '"'"'"'')
[ -n "${URL:-}" ] || { echo "no DATABASE_URL in .env"; exit 1; }

q() { docker exec -i vendorsourcing-db psql "$URL" -At -F' | ' -c "$1" 2>&1; }

hr "row counts"
q "
select 'organisations', count(*)::text from organisations
union all select 'vendors',       count(*)::text from vendors
union all select 'vendor_emails', count(*)::text from vendor_emails
union all select 'crawl_queue',   count(*)::text from crawl_queue
union all select 'search_jobs',   count(*)::text from search_jobs
union all select 'towns',         count(*)::text from towns
union all select 'town_trades',   count(*)::text from town_trades
union all select 'trades',        count(*)::text from trades
union all select 'api_usage',     count(*)::text from api_usage
union all select 'osm_queue',     count(*)::text from osm_queue;" | sed 's/^/  /'

hr "newest and oldest vendor, per org"
q "
select coalesce(o.name,'(no name)'), count(v.*)::text,
       to_char(min(v.created_at),'YYYY-MM-DD HH24:MI'),
       to_char(max(v.created_at),'YYYY-MM-DD HH24:MI')
  from organisations o left join vendors v on v.org_id = o.id
 group by 1 order by 2 desc;" | sed 's/^/  /'

hr "anything deleted in the last two hours?"
# Postgres does not keep a delete log, but autovacuum statistics do show
# recently dead tuples, which is the next best signal.
q "
select relname, n_live_tup::text, n_dead_tup::text,
       coalesce(to_char(last_autovacuum,'HH24:MI'),'-'),
       coalesce(to_char(last_analyze,'HH24:MI'),'-')
  from pg_stat_user_tables
 where relname in ('vendors','vendor_emails','crawl_queue','towns','search_jobs')
 order by relname;" | sed 's/^/  /'
echo "  (columns: table | live | dead | last autovacuum | last analyze)"

hr "backups on the box"
for d in /var/backups/vendorsourcing /opt/vendorsourcing/backups ~/backups /var/lib/postgresql/backups; do
  [ -d "$d" ] && { echo "  $d:"; ls -lht "$d" 2>/dev/null | head -6 | sed 's/^/    /'; }
done
ls -lht /opt/vendorsourcing/*.sql /opt/vendorsourcing/*.dump 2>/dev/null | head -5 | sed 's/^/  /'
echo "  cron jobs mentioning dump:"
{ crontab -l 2>/dev/null; cat /etc/cron.d/* 2>/dev/null; } | grep -i 'dump\|backup' | sed 's/^/    /' || echo "    none"

hr "EBS snapshots would be outside the box — check in AWS if needed"

hr "how deploy.sh runs the tests (the bit I still have not seen)"
grep -n -i -B3 -A8 'test' infra/scripts/deploy.sh | sed 's/^/  /' | head -60

hr "what the test files connect to"
grep -n -i 'DATABASE_URL\|withOwner\|ownerPool\|appPool\|new pg.Pool\|connectionString' \
  test/*.mjs 2>/dev/null | sed 's/^/  /' | head -30
echo
echo "  and any shared helper:"
ls -1 test/ | sed 's/^/    /'
REMOTE

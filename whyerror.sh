#!/usr/bin/env bash
# whyerror.sh — what the API actually said. READ ONLY.
#
#   ./whyerror.sh
#
# Run from ~/vendorsourcing.
#
# "Internal server error" is Fastify's generic 500 body; the real message is
# in the journal. This pulls it, then checks the two things most likely to
# have caused it:
#
#   1. duplicate osm_id inside one upload chunk — Postgres rejects
#      ON CONFLICT DO UPDATE when the same key appears twice in one
#      statement ("cannot affect row a second time"), which would 500 one
#      chunk and stop the upload exactly where it stopped
#   2. migration 035 not actually applied, so emails/confidence/source_url
#      are missing and the worker's UPDATE would fail
#
# Changes nothing.

set -uo pipefail

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE'
set -uo pipefail
cd /opt/vendorsourcing || exit 1

hr() { printf '\n\033[1m══ %s\033[0m\n' "$*"; }

hr "the API's own words, last 30 minutes"
sudo journalctl -u vendorsourcing-api --since '-30 min' --no-pager 2>/dev/null \
  | grep -iE 'error|500|statusCode|osm|conflict|duplicate|constraint|syntax' \
  | tail -40 | sed 's/^/  /' \
  || echo "  (nothing matched)"

hr "the last 25 lines whatever they say"
sudo journalctl -u vendorsourcing-api -n 25 --no-pager 2>/dev/null | sed 's/^/  /'

hr "did 035 apply?"
URL=$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2- | tr -d '"'"'"'')
q() { docker exec -i vendorsourcing-db psql "$URL" -At -F' | ' -c "$1" 2>&1; }

q "select column_name from information_schema.columns
    where table_name='osm_queue'
      and column_name in ('emails','confidence','source_url','vendor_id')
    order by column_name;" | sed 's/^/  /'
echo "  (want: confidence, emails, source_url — and NO vendor_id)"
echo
q "select max(applied)::text from schema_migrations;" | sed 's/^/  migrations applied: /'

hr "what landed, and are there duplicates?"
q "select count(*)::text || ' rows, '
        || count(distinct osm_id)::text || ' distinct osm_id, '
        || count(*) filter (where osm_id is null or osm_id = '')::text || ' blank'
     from osm_queue;" | sed 's/^/  /'

hr "statuses"
q "select status, count(*)::text from osm_queue group by status order by 2 desc;" \
  | sed 's/^/  /'
REMOTE

echo
printf '\n\033[1m══ your local crawl-queue.csv\033[0m\n'
# The duplicate, if there is one, is in the file — worth knowing before
# blaming the server.
found=""
for p in ~/vendorsourcing/germany-crawl-queue.csv \
         ~/vendorsourcing/crawl-queue.csv \
         ~/Downloads/germany-crawl-queue.csv \
         ~/Downloads/crawl-queue.csv \
         ~/osm/germany-crawl-queue.csv; do
  [ -f "$p" ] && { found="$p"; break; }
done
if [ -z "$found" ]; then
  found=$(find ~ -maxdepth 4 -name '*crawl-queue*.csv' -size +1M 2>/dev/null | head -1)
fi

if [ -n "$found" ]; then
  echo "  $found"
  total=$(($(wc -l < "$found") - 1))
  # osm_id is the first column in the harvest output.
  dupes=$(tail -n +2 "$found" | cut -d, -f1 | sort | uniq -d | head -5)
  ndupes=$(tail -n +2 "$found" | cut -d, -f1 | sort | uniq -d | wc -l | tr -d ' ')
  printf '  %s data rows, %s duplicated osm_id values\n' "$total" "$ndupes"
  [ -n "$dupes" ] && { echo "  first few:"; printf '%s\n' "$dupes" | sed 's/^/    /'; }
else
  echo "  (not found — tell me where it is and I will check it)"
fi

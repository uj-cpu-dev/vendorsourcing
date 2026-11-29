#!/usr/bin/env bash
# Apply migrations in order, once each, inside a transaction per file.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [ -f .env ]; then set -a; . ./.env; set +a; fi

psql() { docker compose exec -T db psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d vendorsourcing "$@"; }

psql -q -c "create table if not exists schema_migrations (
  filename text primary key, applied_at timestamptz not null default now());"

for f in db/migrations/*.sql; do
  name=$(basename "$f")
  if [ -n "$(psql -tAc "select 1 from schema_migrations where filename='$name'")" ]; then
    echo "  skip     $name"; continue
  fi
  echo "  applying $name"
  # begin/commit wrap so a failure part-way leaves nothing behind
  { echo "begin;"; cat "$f";
    echo "insert into schema_migrations(filename) values ('$name');"; echo "commit;"; } \
    | psql -q
done

echo
psql -c "select count(*) as applied from schema_migrations;"

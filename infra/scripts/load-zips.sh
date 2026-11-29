#!/usr/bin/env bash
# =============================================================================
# Load the US ZIP reference table from GeoNames.
#
# ~41,000 rows. Free, CC BY 4.0 (attribution is in the README). This is what
# makes geography free: no Geocoding API, no per-call cost, no rate limit, and
# no second Google free-tier bucket to burn.
#
# Idempotent — safe to re-run when GeoNames publishes an update.
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/../.."
if [ -f .env ]; then set -a; . ./.env; set +a; fi

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
URL=https://download.geonames.org/export/zip/US.zip

echo "==> downloading $URL"
curl -fsSL "$URL" -o "$TMP/US.zip"
unzip -q -o "$TMP/US.zip" -d "$TMP"

# GeoNames postal format is tab-separated:
#  1 country  2 postal_code  3 place_name  4 admin1_name  5 admin1_code
#  6 admin2_name(county)  7 admin2_code  8 admin3_name  9 admin3_code
# 10 latitude 11 longitude 12 accuracy
#
# Keep only 5-digit ZIPs with a 2-letter state and real coordinates. GeoNames
# includes a handful of malformed rows and territories we can't search.
awk -F'\t' 'length($2)==5 && $2 ~ /^[0-9]+$/ && length($5)==2 && $10!="" && $11!="" {
  gsub(/"/,"",$3); gsub(/"/,"",$6);
  print $2 "\t" $3 "\t" $5 "\t" $6 "\t" $10 "\t" $11
}' "$TMP/US.txt" | sort -u -k1,1 > "$TMP/zips.tsv"

echo "==> $(wc -l < "$TMP/zips.tsv") rows ready"

# Stage inside the container, then upsert in one transaction. Staging first
# means a truncated download can never damage a good live table.
docker compose cp "$TMP/zips.tsv" db:/tmp/zips.tsv

docker compose exec -T db psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d vendorsourcing <<'SQL'
begin;
create temp table zip_stage (
  zip text, city text, state_code text, county text,
  lat double precision, lng double precision
) on commit drop;

copy zip_stage from '/tmp/zips.tsv' with (format text, delimiter E'\t', null '');

do $$
begin
  if (select count(*) from zip_stage) < 30000 then
    raise exception 'only % staged rows — refusing to load a truncated file',
      (select count(*) from zip_stage);
  end if;
end $$;

insert into zip_codes (zip, city, state_code, county, lat, lng)
select zip, city, state_code, nullif(county,''), lat, lng from zip_stage
on conflict (zip) do update
  set city = excluded.city, state_code = excluded.state_code,
      county = excluded.county, lat = excluded.lat, lng = excluded.lng;
commit;
SQL

docker compose exec -T db rm -f /tmp/zips.tsv

docker compose exec -T db psql -U "$POSTGRES_USER" -d vendorsourcing -c \
  "select count(*) as zip_codes, count(distinct state_code) as states,
          count(distinct (lower(city), state_code)) as towns from zip_codes;"

cat <<'EOF'

  Loaded. Sanity checks worth running now:
    select * from resolve_place('98022');           -- Enumclaw, WA
    select add_coverage('<org-uuid>','56560',25);   -- Moorhead -> {MN,ND}

  Population is NOT in the GeoNames file, so towns.population stays NULL and
  priority falls back to property_count — which is the term that matters
  anyway. To enable population tie-breaking for towns where you hold no homes,
  enrich from SimpleMaps US Zips (free tier, CC BY 4.0) with:
    update zip_codes z set population = s.population from simplemaps_stage s
     where s.zip = z.zip;
EOF

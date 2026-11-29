#!/usr/bin/env bash
# =============================================================================
# Load a country's postcode reference table from GeoNames.
#
#   ./infra/scripts/load-postcodes.sh GB
#   ./infra/scripts/load-postcodes.sh AU IE
#
# Free, CC BY 4.0 (attribution is in the README). This is what makes geography
# free in every country, not just the US: no Geocoding API, no per-call cost,
# no rate limit, and no second Google free-tier bucket to burn.
#
# Supersedes load-zips.sh, which was `load-postcodes.sh US` with the country
# hard-coded. That script still works and still loads the US.
#
# Idempotent — safe to re-run when GeoNames publishes an update.
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/../.."
# `[ -f .env ] && ...` under `set -e` exits the script when .env is absent.
# Learned the hard way, in three separate scripts.
if [ -f .env ]; then set -a; . ./.env; set +a; fi

if [ $# -eq 0 ]; then
  echo "usage: $0 <ISO-2 country code> [more codes...]" >&2
  echo "  e.g. $0 GB AU IE" >&2
  exit 1
fi

PSQL=(docker compose exec -T db psql -U "${POSTGRES_USER:-postgres}" \
      -d "${POSTGRES_DB:-vendorsourcing}" -v ON_ERROR_STOP=1 -q)

for RAW in "$@"; do
  CC=$(echo "$RAW" | tr '[:lower:]' '[:upper:]')

  # Refuse a country the schema does not know about, rather than loading rows
  # that violate the foreign key halfway through.
  KNOWN=$("${PSQL[@]}" -tAc \
    "select count(*) from countries where code = '$CC'" | tr -d '[:space:]')
  if [ "$KNOWN" != "1" ]; then
    echo "!! $CC is not in the countries table — add it in a migration first" >&2
    exit 1
  fi

  TMP=$(mktemp -d)
  URL="https://download.geonames.org/export/zip/${CC}.zip"

  echo "==> $CC: downloading $URL"
  if ! curl -fsSL "$URL" -o "$TMP/$CC.zip"; then
    echo "!! GeoNames has no postal file for $CC" >&2
    echo "   Some countries publish none at all; others (NL, ES) restrict it." >&2
    rm -rf "$TMP"; exit 1
  fi
  unzip -q -o "$TMP/$CC.zip" -d "$TMP"

  # GeoNames postal format, tab-separated:
  #  1 country  2 postal_code  3 place_name  4 admin1_name  5 admin1_code
  #  6 admin2_name  7 admin2_code  8 admin3_name  9 admin3_code
  # 10 latitude 11 longitude 12 accuracy
  #
  # admin1_CODE is empty for several countries (the UK gives a name in field 4
  # and nothing in field 5), so fall back to the name. Without this every UK
  # row would land with an empty region and "Town, County" would never match.
  awk -F'\t' -v cc="$CC" '
    $2 != "" && $3 != "" && $10 != "" && $11 != "" {
      gsub(/"/, "", $3); gsub(/"/, "", $4); gsub(/"/, "", $6);
      region = ($5 != "" ? $5 : $4);
      if (region == "") region = "--";
      # state_code is what searches and dedupe key off, so keep it short and
      # stable; region_name carries the human form.
      printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n",
        cc, $2, $3, substr(region, 1, 32), $4, $6, $10, $11;
    }' "$TMP/$CC.txt" > "$TMP/rows.tsv"

  ROWS=$(wc -l < "$TMP/rows.tsv" | tr -d '[:space:]')
  if [ "$ROWS" -lt 100 ]; then
    echo "!! $CC: only $ROWS usable rows — refusing to load" >&2
    echo "   A near-empty file usually means GeoNames changed the format." >&2
    rm -rf "$TMP"; exit 1
  fi
  echo "    $ROWS rows"

  # The file has to be INSIDE the container before psql can read it.
  #
  # This script previously used `\copy` with the host path in $TMP. `\copy`
  # reads client-side, and the client here is psql running inside the db
  # container — where /tmp/tmp.XXXX does not exist. So every country failed
  # with "No such file or directory", after a successful download and a
  # correct row count, which made it look like a data problem.
  #
  # load-zips.sh (the US-only predecessor) always did this correctly. That is
  # why the US had 40,979 postcodes and every other country had zero: this
  # loader has never once worked.
  docker compose cp "$TMP/rows.tsv" db:/tmp/rows.tsv >/dev/null

  # Load into a staging table, then upsert. A COPY straight into zip_codes
  # would abort the whole file on one duplicate, and GeoNames does ship them.
  "${PSQL[@]}" <<SQL
create temporary table stage_zip (
  country char(2), zip text, city text, state_code text,
  region_name text, county text, lat double precision, lng double precision
);
copy stage_zip from '/tmp/rows.tsv' with (format text, delimiter E'\\t');

insert into zip_codes (country, zip, city, state_code, region_name, county, lat, lng)
select distinct on (country, zip)
       country, zip, city, state_code, region_name, county, lat, lng
  from stage_zip
 order by country, zip
on conflict (country, zip) do update
   set city = excluded.city,
       state_code = excluded.state_code,
       region_name = excluded.region_name,
       county = excluded.county,
       lat = excluded.lat,
       lng = excluded.lng;

select refresh_geonames_ready();
SQL

  docker compose exec -T db rm -f /tmp/rows.tsv

  COUNT=$("${PSQL[@]}" -tAc \
    "select count(*) from zip_codes where country = '$CC'" | tr -d '[:space:]')
  TOWNS=$("${PSQL[@]}" -tAc \
    "select count(distinct (city, state_code)) from zip_codes where country = '$CC'" \
    | tr -d '[:space:]')
  echo "    $CC loaded: $COUNT postcodes, $TOWNS distinct towns"

  rm -rf "$TMP"
done

echo
echo "==> countries now ready:"
"${PSQL[@]}" -c \
  "select code, name, geonames_ready,
          (select count(*) from zip_codes z where z.country = c.code) as postcodes
     from countries c order by sort_order"

cat <<'NOTE'

  Population is NOT in the GeoNames postal file — only in the places dump,
  which load-population.sh handles for the US. Until that runs for a new
  country, every town there has priority 0 and they queue in arbitrary order.
  Worth doing before a first search, or a hamlet will outrank a city.
NOTE

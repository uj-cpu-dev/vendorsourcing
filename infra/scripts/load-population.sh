#!/usr/bin/env bash
# =============================================================================
# Load town populations, so the work queue drains in an order that makes sense.
#
#   ./infra/scripts/load-population.sh US
#   ./infra/scripts/load-population.sh GB IE NZ
#
# Without this every town has priority 0 and the queue is effectively random —
# a sweep spends its budget on "pool service in Comstock, MN" (population ~100)
# instead of Fargo. Free, one download per country, no API.
#
# Source: GeoNames "all places" dump (CC BY 4.0), same host as the postal file.
# The postal file has no population; this one does.
#
# Was hard-coded to the US. Two things had to change to make it work anywhere:
#
#   1. The old admin1 filter was `length($11)==2`, which is true of US state
#      codes and of almost nothing else. It silently dropped every row for
#      every other country.
#
#   2. GeoNames' two files do not agree on how to name a region, and there is
#      no mapping that fixes it. The postal file gives "NSW" for New South
#      Wales, "BY" for Bayern, "ON" for Ontario. The places dump gives "02",
#      "02", "08" — numeric codes — for the same three. A code->name map
#      translates one side but not the other, so the join still misses.
#
#      That produced exactly the failure it always produces here: the loader
#      succeeded and updated zero rows. Australia 0 of 3,171. Canada 0 of
#      1,653. Germany 0 of 10,813.
#
#      So the region is no longer part of the join. Both files carry
#      coordinates, and coordinates are unambiguous. A population row attaches
#      to a postcode when the town NAME matches and the two points are within
#      25 miles of each other — which also fixes the real problem the region
#      was there to solve: telling Springfield, Illinois from Springfield,
#      Missouri.
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/../.."
# `[ -f .env ] && ...` under `set -e` exits the script when .env is absent.
# Learned the hard way, in three separate scripts.
if [ -f .env ]; then set -a; . ./.env; set +a; fi

if [ $# -eq 0 ]; then
  echo "usage: $0 <ISO-2 country code> [more codes...]" >&2
  echo "  e.g. $0 US GB NZ" >&2
  exit 1
fi

PSQL=(docker compose exec -T db psql -v ON_ERROR_STOP=1 \
      -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-vendorsourcing}")

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

FAILED=()

for RAW in "$@"; do
  CC=$(echo "$RAW" | tr '[:lower:]' '[:upper:]')

  KNOWN=$("${PSQL[@]}" -tAqc \
    "select count(*) from countries where code = '$CC'" | tr -d '[:space:]')
  if [ "$KNOWN" != "1" ]; then
    echo "!! $CC is not in the countries table — add it in a migration first" >&2
    FAILED+=("$CC (not in countries)"); continue
  fi

  HAVE_ZIPS=$("${PSQL[@]}" -tAqc \
    "select count(*) from zip_codes where country = '$CC'" | tr -d '[:space:]')
  if [ "$HAVE_ZIPS" -lt 1 ]; then
    echo "!! $CC has no postcodes loaded — run load-postcodes.sh $CC first." >&2
    echo "   Population attaches to postcodes; on its own it has nothing to" >&2
    echo "   attach to." >&2
    FAILED+=("$CC (no postcodes)"); continue
  fi

  URL="https://download.geonames.org/export/dump/${CC}.zip"
  echo "==> $CC: downloading $URL"
  if ! curl -fsSL "$URL" -o "$TMP/$CC.zip"; then
    echo "!! GeoNames has no places dump for $CC" >&2
    FAILED+=("$CC (no dump)"); continue
  fi
  unzip -q -o "$TMP/$CC.zip" -d "$TMP"

  # GeoNames dump columns (tab separated):
  #  1 geonameid   2 name        3 asciiname   4 alternatenames  5 lat  6 lng
  #  7 feature_class            8 feature_code 9 country        10 cc2
  # 11 admin1(code)            12 admin2      ...              15 population
  #
  # feature_class P = populated place. Anything else is a river, a school, a
  # mountain — matching those to a town name would produce nonsense.
  # EVERY name the place is known by, not just the primary one.
  #
  # Field 2 is nominally the local name and field 3 its ASCII form, but that
  # is not reliable. GeoNames' record for Munich — the one carrying the
  # 1,505,005 population — has name="Munich" in field 2. The only rows
  # actually spelled "München" are two villages with population 0. The postal
  # file, meanwhile, calls Munich's postcodes "München".
  #
  # So no primary-name strategy can work: keying on field 3 lost München and
  # Köln, keying on fields 2 and 3 recovered Köln and still lost München.
  # Whether a city's German, English or French name lands in field 2 varies
  # record by record.
  #
  # Field 4 is the comma-separated list of every alternate name, and the local
  # form is reliably in there. Emitting all of them costs perhaps 20 rows per
  # place — a few hundred thousand in a temp table, which is nothing — and
  # removes the guesswork entirely.
  #
  # False matches are bounded by the 25-mile radius in the SQL: an alternate
  # name can only attach a population to a postcode that is already next to
  # that place.
  awk -F'\t' -v cc="$CC" '$7=="P" && $9==cc && $15+0 > 0 && $5 != "" && $6 != "" {
    gsub(/"/,"",$2); gsub(/"/,"",$3); gsub(/"/,"",$4);
    delete seen;
    n = split($2 "," $3 "," $4, names, ",");
    for (i = 1; i <= n; i++) {
      nm = tolower(names[i]);
      gsub(/^[ \t]+|[ \t]+$/, "", nm);
      if (nm == "" || length(nm) < 2 || nm in seen) continue;
      seen[nm] = 1;
      print nm "\t" $5 "\t" $6 "\t" $15;
    }
  }' "$TMP/$CC.txt" > "$TMP/pop.tsv"

  ROWS=$(wc -l < "$TMP/pop.tsv" | tr -d '[:space:]')
  # 5000 was the old floor, which is right for the US and wrong for Ireland.
  # 200 still catches a truncated download without rejecting a small country.
  if [ "$ROWS" -lt 200 ]; then
    echo "!! $CC: only $ROWS populated places — refusing a truncated file" >&2
    FAILED+=("$CC (only $ROWS rows)"); continue
  fi
  echo "    $ROWS populated places"

  docker compose cp "$TMP/pop.tsv" db:/tmp/pop.tsv >/dev/null
  "${PSQL[@]}" -v cc="$CC" <<'SQL'
begin;
create temp table pop_stage (
  city text, lat double precision, lng double precision, population int
) on commit drop;
copy pop_stage from '/tmp/pop.tsv' with (format text, delimiter E'\t');
create index on pop_stage (city);

-- For each postcode, the nearest populated place of the same name within 25
-- miles. GeoNames lists a city plus every township and division inside it, so
-- "nearest" alone is not enough — take the LARGEST among the close ones,
-- which is the city rather than one of its subdivisions.
--
-- Every statement is scoped to one country: town names repeat across borders
-- and an unscoped update would hand one country's populations to another's.
update zip_codes z set population = (
    select p.population
      from pop_stage p
     where p.city = lower(z.city)
       and p.lat between z.lat - 0.4 and z.lat + 0.4     -- cheap prefilter
       and p.lng between z.lng - 0.6 and z.lng + 0.6
       and miles_between(z.lat, z.lng, p.lat, p.lng) <= 25
     order by p.population desc
     limit 1)
 where z.country = :'cc'
   -- Without this guard the subquery returns NULL for a postcode with no
   -- match and the UPDATE writes that NULL over a value a previous run found.
   and exists (
     select 1 from pop_stage p
      where p.city = lower(z.city)
        and p.lat between z.lat - 0.4 and z.lat + 0.4
        and p.lng between z.lng - 0.6 and z.lng + 0.6
        and miles_between(z.lat, z.lng, p.lat, p.lng) <= 25);

-- Towns already added, and their queue rows. town_priority() makes
-- property_count lexicographically dominant, so this only orders the towns
-- where you hold no homes.
update towns t set population = z.population,
                   priority = town_priority(z.population, t.property_count)
  from (
    select country, city, state_code, max(population) population
      from zip_codes where country = :'cc' and population is not null
     group by country, city, state_code
  ) z
 where t.country = z.country and t.city = z.city
   and t.state_code = z.state_code;

update town_trades tt set priority = t.priority
  from towns t
 where tt.town_id = t.id
   and t.country = :'cc'
   and tt.priority is distinct from t.priority;
commit;
SQL
  docker compose exec -T db rm -f /tmp/pop.tsv

  "${PSQL[@]}" -tAq -v cc="$CC" <<'SQL'
select '    ' || :'cc' || ': ' ||
       count(*) filter (where population is not null) || ' of ' || count(*) ||
       ' postcodes now carry a population'
  from zip_codes where country = :'cc';
SQL

  # Print the ranking, every time.
  #
  # Four separate join bugs shipped today because the summary said "succeeded"
  # and the actual output was never shown. A coverage percentage cannot tell
  # you that Munich is missing; a top-five list can, at a glance, to anyone who
  # knows the country.
  echo "    largest towns found (sanity-check these against what you know):"
  "${PSQL[@]}" -tAq -v cc="$CC" <<'SQL'
select '      ' || rpad(city, 24) || to_char(pop, 'FM9,999,999')
  from (select city, max(population) pop
          from zip_codes
         where country = :'cc' and population is not null
         group by city order by pop desc limit 5) t;
SQL
done

echo
echo "==> coverage by country:"
"${PSQL[@]}" -c "
select c.code, c.name,
       (select count(*) from zip_codes z where z.country = c.code) as postcodes,
       (select count(*) from zip_codes z
         where z.country = c.code and z.population is not null) as with_population
  from countries c where c.active order by c.sort_order"

if [ ${#FAILED[@]} -gt 0 ]; then
  echo
  echo "!! did not load: ${FAILED[*]}"
  echo "   Countries GeoNames does not publish a dump for cannot be prioritised."
  echo "   They still SEARCH — towns just queue in arbitrary order."
  exit 1
fi

cat <<'EOF'

  Loaded. The queue drains largest-first, so a run spends its budget where
  contractors actually are.

  Towns added BEFORE this ran are backfilled. Towns added after pick up
  population automatically from zip_codes.
EOF

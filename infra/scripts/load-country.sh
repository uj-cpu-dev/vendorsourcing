#!/usr/bin/env bash
# =============================================================================
# Make a country usable: postcodes, then populations.
#
#   ./infra/scripts/load-country.sh NZ
#   ./infra/scripts/load-country.sh IE DE FR ES NL
#   ./infra/scripts/load-country.sh --all        # every active country
#
# A country in the dropdown is not the same as a country you can search. The
# dropdown comes from the `countries` table; searching needs GeoNames data:
#
#   postcodes   turn "Auckland" into a lat/lng and a radius     REQUIRED
#   population  decide which town in that radius goes first     STRONGLY WANTED
#
# Without postcodes, typing a location resolves to nothing and the estimate
# says so. Without population, it searches — but in arbitrary order, so a
# hamlet outranks a city and a capped run spends its budget in the wrong place.
#
# This runs both, per country, and keeps going when one fails rather than
# stopping the batch. GeoNames does not publish for every country, and finding
# that out one `curl` at a time is nobody's afternoon.
# =============================================================================
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
if [ -f .env ]; then set -a; . ./.env; set +a; fi

PSQL=(docker compose exec -T db psql -tAq \
      -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-vendorsourcing}")

if [ $# -eq 0 ]; then
  echo "usage: $0 <ISO-2 code> [more codes...]" >&2
  echo "       $0 --all" >&2
  exit 1
fi

if [ "${1:-}" = "--all" ]; then
  # shellcheck disable=SC2207
  CODES=($("${PSQL[@]}" -c \
    "select code from countries where active order by sort_order" | tr -d '\r'))
  echo "==> every active country: ${CODES[*]}"
else
  CODES=("$@")
fi

declare -a GOOD=() PARTIAL=() NONE=()

for CC in "${CODES[@]}"; do
  CC=$(echo "$CC" | tr '[:lower:]' '[:upper:]')
  [ -n "$CC" ] || continue

  printf '\n\033[1m========== %s ==========\033[0m\n' "$CC"

  # Invoked through `bash` rather than as `./script`.
  #
  # unzip does not preserve the executable bit. Extracting a handover zip left
  # these scripts mode 644, `./load-postcodes.sh` returned "Permission denied",
  # and this wrapper reported that as "GeoNames publishes no postal file" — a
  # confident, specific, completely wrong diagnosis of somebody else's system.
  #
  # A wrapper must not translate an exit code it did not understand into a
  # cause. Hence `bash`, and hence the message below distinguishes "the loader
  # failed" from "the data is not there".
  if bash ./infra/scripts/load-postcodes.sh "$CC"; then
    if bash ./infra/scripts/load-population.sh "$CC"; then
      GOOD+=("$CC")
    else
      # Searchable, just not well ordered. Worth saying out loud rather than
      # burying in a non-zero exit code.
      PARTIAL+=("$CC")
    fi
  else
    NONE+=("$CC")
  fi
done

printf '\n\033[1m==> result\033[0m\n'
[ ${#GOOD[@]}    -gt 0 ] && printf '  \033[32mready\033[0m            %s\n' "${GOOD[*]}"
[ ${#PARTIAL[@]} -gt 0 ] && printf '  \033[33msearchable\033[0m       %s\n' "${PARTIAL[*]}" \
  && printf '                   (no population — towns queue in arbitrary order)\n'
if [ ${#NONE[@]} -gt 0 ]; then
  printf '  \033[31mfailed\033[0m           %s\n' "${NONE[*]}"
  printf '                   The postcode loader exited non-zero. Scroll up for\n'
  printf '                   the actual error — it is printed above this summary.\n'
  printf '\n'
  printf '                   If EVERY country failed, it is not the data: it is\n'
  printf '                   curl, unzip, disk space, or network egress. Check\n'
  printf '                   one country by hand before concluding anything:\n'
  printf '                     bash ./infra/scripts/load-postcodes.sh US\n'
  printf '\n'
  printf '                   Only if a country fails ALONE, while others load,\n'
  printf '                   does GeoNames genuinely lack a file for it. Then\n'
  printf '                   deactivate it in a migration rather than leaving it\n'
  printf '                   in the dropdown.\n'
fi

printf '\n'
docker compose exec -T db psql -U "${POSTGRES_USER:-postgres}" \
  -d "${POSTGRES_DB:-vendorsourcing}" -c "
select c.code, c.name,
       (select count(*) from zip_codes z where z.country = c.code) as postcodes,
       (select count(*) from zip_codes z
         where z.country = c.code and z.population is not null) as with_pop
  from countries c where c.active order by c.sort_order"

[ ${#NONE[@]} -eq 0 ]

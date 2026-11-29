# Making a country searchable

Being in the dropdown and being searchable are two different things. The
dropdown comes from the `countries` table. Searching needs reference data from
GeoNames, and until it is loaded you get *"Postcode data for X is not loaded,
so locations there will not resolve yet."*

That message is accurate. It is also the whole problem: the country list was
opened up before the data behind it was.

## The two datasets

| | What it does | Without it |
|---|---|---|
| **Postcodes** | Turns "Auckland" into a lat/lng, and a radius into a list of towns | Nothing resolves. The country is unusable. |
| **Population** | Decides which town inside that radius is searched first | It searches, but in arbitrary order — a hamlet outranks a city, and a capped run spends its budget in the wrong place. |

Both are free, CC BY 4.0, one download each, no API key and no per-call cost.
Attribution is in the README.

## Load one, or all

```bash
ssh -4 -i ~/.ssh/vendorsourcing.pem ubuntu@app.minimaxproperties.com
cd /opt/vendorsourcing

./infra/scripts/load-country.sh NZ          # one
./infra/scripts/load-country.sh IE DE FR    # several
./infra/scripts/load-country.sh --all       # every active country
```

`--all` takes a while — it is one postal download plus one places dump per
country, and the places dumps are the big ones. Run it in a `screen` or
`tmux` session if the connection is flaky.

The script keeps going when a country fails, and ends with one of three
verdicts each:

- **ready** — postcodes and population both loaded. Fully usable.
- **searchable** — postcodes loaded, no population. Works, but the queue order
  is arbitrary. Acceptable for a small country; not for a large one.
- **no data** — GeoNames publishes no postal file. The country cannot resolve
  locations at all.

## When a country comes back "no data"

Deactivate it. Leaving it in the dropdown promises something the system cannot
do, and the amber warning is a worse experience than simply not offering it.

```sql
-- in a NEW migration, never by editing an applied one
update countries set active = false where code in ('XX','YY');
```

## Why this was harder than "run the script"

The postcode loader already worked for any country. The population loader did
not, for two reasons worth remembering:

**The old admin1 filter was `length($11) == 2`.** That is true of US state
codes and of almost nothing else, so every row for every other country was
silently dropped. Not an error — an empty result.

**GeoNames' two files disagree about the join key.** The postal file gives an
admin1 *code* in field 5, except where it is empty and the loader falls back
to the *name* in field 4 — which is what happens for the UK. The places dump
always gives the code. So `zip_codes.state_code` holds `ND` for the US and
`England` for the UK, and joining on the code alone matches nothing in the
second case.

The fix loads `admin1CodesASCII.txt` (the official code → name map) and emits
each population row under both spellings, so the join lands whichever form the
postcode loader chose.

Both bugs had the same shape: the loader completed successfully and updated
zero rows. Worth checking `with_population` in the summary table rather than
trusting the exit code.

## Checking afterwards

The script prints this, but it is worth knowing by hand:

```sql
select c.code, c.name,
       (select count(*) from zip_codes z where z.country = c.code) as postcodes,
       (select count(*) from zip_codes z
         where z.country = c.code and z.population is not null) as with_pop
  from countries c where c.active order by c.sort_order;
```

`postcodes > 0` means locations resolve. `with_pop` near `postcodes` means the
queue is sensibly ordered. A country with postcodes and `with_pop = 0` is the
signature of the join failing — not of GeoNames lacking the data.

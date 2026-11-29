# Status — end of Day 1, Fri 14 Aug 2026

---

## What is running right now

A **t4g.medium in us-east-1** at `app.minimaxproperties.com`, with:

| | |
|---|---|
| **PostgreSQL 16.10** | Docker, healthy, on its own 30 GB encrypted EBS volume at `/mnt/pgdata/data`, bound to `127.0.0.1` only, data checksums on |
| **Schema** | 10 migrations applied — 21 tables/views, ~72 functions |
| **ZIP reference** | 40,979 US postal codes → **29,542 distinct towns**, 52 states |
| **Trades** | 20 seeded, each with the CLI's 7 query templates |
| **Blocklist** | 17 lead-gen domains, exactly the CLI's list |
| **Coverage** | 1 market loaded (Fargo–Moorhead), 26 towns, 520 town-trades queued |
| **Caddy** | running, automatic TLS |
| **Backups** | nightly `pg_dump` → S3 at 03:15, daily EBS snapshots, disk alarm every 10 min |

**Not running yet, by design:** the API and worker. They're systemd units
pointing at `dist/api` and `dist/worker`, which get built on Days 2–3. Nothing
has called Google yet; your query budget is untouched.

---

## The milestone, in one line

**The database can turn a ZIP code into a priced, queued work plan — and it
handles state borders correctly.**

That's the thing the whole system rests on. Everything from here is code that
reads this queue and does work; the hard modelling is done and tested.

### Proof, from your box

```
select * from resolve_place('98022');
   city   | state_code |   lat   |    lng
 Enumclaw | WA         | 47.2665 | -122.0314

select * from estimate_coverage(<org>, '56560');
 new_towns | new_town_trades | queries | months_of_free_budget | cost_if_rushed
        26 |             520 |    1040 |                   1.0 |          36.40

select add_coverage(<org>, '56560', 25);   -- 26 towns
    city     | state_code | allowed_states
 Fargo       | ND         | {MN,ND}
 West Fargo  | ND         | {MN,ND}
 Moorhead    | MN         | {MN,ND}
 ...
```

You typed a Minnesota ZIP. It returned Fargo, North Dakota — with `{MN,ND}` on
every row, so the state filter will keep North Dakota contractors for a
Minnesota market. Under the original CLI, `--state MN` would have discarded the
entire Fargo trade base and Moorhead would have looked like a dead market.

Same mechanism handles Texarkana `{TX,AR}`. No list of border towns to
maintain — the geometry works it out.

---

## What Day 1 taught us that changes the plan

`estimate_coverage` returned **1.0 months of free budget for a single market**.
26 towns × 20 trades × 2 templates = 1,040 queries against a 1,000/month
allowance. Extrapolated to ~140 regions: **12 years**, not the 4.7 I had
estimated from an assumed 10-town ring.

The cause is in the town list: Borup, Comstock, Perley, Wolverton, Amenia,
Christine — hamlets of a few hundred people, each costing the same 40 queries
as Fargo and each certain to return nothing at a 4.3★ / 25-review bar.

And **every town came back `priority 0`**, because GeoNames carries no
population and no properties are loaded yet. The queue would currently drain in
arbitrary order — Fargo and Borup equally likely to go first.

| radius / filter | towns | queries | 140 regions |
|---|---|---|---|
| 25 mi, no floor *(current)* | 26 | 1,040 | 12 yr |
| 25 mi, pop ≥ 1,000 | 12 | 480 | 6 yr |
| 25 mi, pop ≥ 2,500 | 6 | 240 | **3 yr** |
| 15 mi, pop ≥ 2,500 | 4 | 160 | 2 yr |

Trimming 20 trades to the 12 your reps actually call takes the third row to
~1.7 years.

**Moved into Day 4:** load SimpleMaps population into `zip_codes`, add a
`min_population` floor to `add_coverage`. Both free, and together they're a 4×
improvement in what your budget buys. Your property import lands the same day
and will dominate priority once loaded.

---

## Bugs found and fixed

**In the schema — caught by my own tests, before you saw it.** Priority was
`population + property_count * 500`, which let Fargo (85k people, no homes)
outrank Texarkana (56k, forty homes). Since the queue only drains from the top,
you'd have spent every month sourcing contractors for cities you own nothing
in. Fixed to make `property_count` lexicographically dominant; two regression
tests pin it.

**In the infrastructure — caught by you, expensively.** Six: the IPv6 `curl`
building an unusable security-group rule; `docker-compose.yml` in the wrong
directory; mounting the EBS volume root instead of a subdirectory, so
`lost+found` blocked initdb; `awscli` no longer packaged on Ubuntu 24.04;
migrate/alter-role ordering; and an unquoted `USER_AGENT` silently truncating
`.env` from line 38 down.

All six are now fixed in `bootstrap.sh`, `docker-compose.yml`, `.env.example`
and the README's Gotchas section. The split is the lesson: one bug in the part
I could execute, six in the part I could not.

---

## Ready for Day 2

Auth: `users` with argon2, JWT, rep state-scoping, and the `SET LOCAL
app.user_id` bridge so the RLS policies work against real logins.

**Needed from you:** the email and a password for your admin account — the row
currently holds `PLACEHOLDER` and nothing can log in.

**For Day 4, no rush:** the full region list, and the property extract
(city / state / ZIP is enough).

---

## Run this any time

```bash
./infra/scripts/preflight.sh            # free
./infra/scripts/preflight.sh --google   # also spends one Places call
```

Replaces the manual checkpoints: environment, storage, database, budget, web,
backups — one command, one paste. It explicitly checks the `.env`-parsing trap
that cost us an hour, and it never curls the public hostname from the instance,
because AWS doesn't hairpin and that always looks like an outage when nothing
is wrong.

# Day 1 — Fri 14 Aug · complete

Everything that doesn't need your credentials is done **and tested against a
real PostgreSQL**, not just parse-checked. The remaining Day 1 work is the
half-hour of AWS provisioning, which needs your account.

---

## What shipped

**Ten migrations, reconciled for self-hosted Postgres.** The old
`supabase/migrations` set is superseded by `db/migrations`:

- No `auth.users`, no `auth.uid()`. The API sets `SET LOCAL app.user_id` and
  every policy reads from that.
- **Dropped the pgcrypto dependency** — `gen_random_uuid()` has been core since
  PG13, so requiring the extension was pointless.
- **`markets` and `job_towns` are gone.** A job is now "drain N town-trades off
  the priority queue inside the granted budget," which is what 0007's dynamic
  geography needs. This was the reconciliation flagged in GEOGRAPHY.md.
- `users` carries `role` and `state_codes[]` for rep scoping.
- 20 trades seeded, 17 blocked domains (exactly the CLI's list, no additions).

**Infrastructure, ready to run:** `bootstrap.sh` (one shot, Ubuntu 24.04 on
t4g.medium), pinned `postgres:16.10` in Compose on a separate EBS volume,
Caddy with automatic TLS, systemd units, `migrate.sh`, `load-zips.sh`,
`backup.sh`, `check-disk.sh`, `.env.example`.

**A test suite that runs anywhere:** `db/test/schema.test.mjs`. Applies all ten
migrations to a real Postgres and asserts 27 behaviours in about two seconds,
with no Docker and no credentials.

---

## The bug the tests caught

Worth reading, because it would have quietly wasted your Google budget for
months.

My first priority formula was `population + property_count * 500`. The test
asserted that Texarkana TX — where the fixture holds 40 homes — should be
searched before Fargo ND, where it holds none. It failed:

```
Fargo ND      (pop 85,000, homes  0)  priority 85,000
Texarkana TX  (pop 56,000, homes 40)  priority 76,000
```

A weighted sum always lets a big enough city with no homes outrank a town you
actually service. Since the queue only ever drains from the top, the practical
effect is that **you'd have spent your free 1,000 queries a month sourcing
contractors for cities where you own nothing**, and wondered why coverage in
your real markets never improved.

Fixed by making `property_count` lexicographically dominant rather than
weighted — any town with a home beats every town without one, and population
only breaks ties among towns where you hold nothing. `bigint`, because 24,000
homes overflows `int4`. Two regression tests pin it.

After the fix, the claim test visibly changed which town gets searched first:
Texarkana instead of Fargo. That's the whole system working as intended.

---

## Test output

```
--- resolve_place ---
  PASS  ZIP 98022 -> Enumclaw WA
  PASS  "Enumclaw, WA" resolves
  PASS  "Enumclaw WA" (no comma) resolves
  PASS  unresolvable returns 0 rows (not an error)

--- estimate_coverage (preview before commit) ---
  PASS  preview for Moorhead
        4 towns, 80 town-trades, 160 queries, 0.2 months, $5.60 if rushed

--- add_coverage: BORDER MARKETS ---
  PASS  Moorhead allowed_states = {MN,ND}
  PASS  Fargo ND pulled into a MN anchor
  PASS  West Fargo ND included
  PASS  Valley City ND (~63mi) EXCLUDED
  PASS  Texarkana TX allowed_states = {AR,TX}
  PASS  Texarkana AR side captured
  PASS  Nashville AR (~37mi) EXCLUDED

--- idempotency ---
  PASS  re-running add_coverage adds nothing (6 -> 6)

--- queue seeding ---
  PASS  town_trades = towns x 20 trades (6 x 20 = 120)

--- property priority ---
  PASS  40 homes lifts Texarkana TX above bigger Fargo
  PASS  REGRESSION: 1 home in a hamlet beats a 10M-person city with none
  PASS  REGRESSION: 24,000 homes does not overflow
  PASS  town_trades priority mirrors towns after refresh

--- budget ledger ---
  PASS  grants 300 of 1000
  PASS  caps second grant at remaining 700
  PASS  returns 0 once exhausted
  PASS  release returns budget to the month

--- start_sweep_job respects budget ---
  PASS  job never claims more than budget covers
  PASS  budget ledger matches the grant

--- claim + finish round trip ---
  PASS  claim returns town, trade and templates
  PASS  2-of-7 templates leaves status 'deferred'
  PASS  job counters folded

27 passed, 0 failed
```

**The border-market cases were meant to be the Day 4 gate. They pass today.**
Moorhead really does come back `{MN, ND}`, and Fargo is pulled in from a
Minnesota anchor.

---

## Decisions made while building

- **`shared_buffers=1GB`, `max_connections=60`** on a 4 GB box, leaving room
  for the worker at concurrency 20. Above concurrency 50 you want t4g.large,
  and at that point RDS is cheaper than co-locating — the note is in
  `.env.example` next to the setting.
- **`--data-checksums` at initdb.** Cannot be enabled afterwards. On a
  self-managed database with a re-derivable but expensive dataset, silent
  corruption is the failure mode worth paying 2% for.
- **`load-zips.sh` stages before it loads** and aborts under 30,000 rows, so a
  truncated download can't damage a good table.
- **`backup.sh` refuses to upload a dump under 100 KB.** An empty backup that
  uploads cleanly is worse than a loud failure.
- **Postgres binds to `127.0.0.1` only.** Nothing reaches 5432 from outside.
- **Two database roles.** The API connects as `app` (RLS applies, cannot write
  `vendor_emails`); the worker connects as owner. The no-guessed-addresses rule
  is enforced by the grant, not by convention.

---

## Blocked on you — this is the whole remaining Day 1

1. **AWS access** + confirm the account is on the **Paid plan**. On the Free
   plan it gets restricted when the $200 credits run out, mid-crawl.
2. **The Google Places key** — set as `GOOGLE_PLACES_API_KEY` in `.env` on the
   box. Do not send it to me; it belongs on the instance only.
3. **A domain** for `APP_DOMAIN` so Caddy can get a certificate.
4. **The full region list** (Day 4, not blocking today).

Once I have 1 and 3: `bootstrap.sh`, `migrate.sh`, `load-zips.sh`, and Day 1's
gate — 41,000 ZIPs loaded and `resolve_place('98022')` returning Enumclaw from
your own database — is about thirty minutes.

**Day 2 (auth) is not blocked by any of this.** If AWS access takes until
Monday I'll build auth against the local Postgres and deploy both at once.
The schedule holds.

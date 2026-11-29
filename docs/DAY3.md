# Day 3 — Sourcing worker · complete

**85 assertions passing** (58 application + 27 schema). Built and tested here.
**Not deployed** — that's the Day 4 milestone, when there's a real search to run.

---

## The gate: differential test against the Python

I can't call Google from my sandbox, so "port it faithfully" needed a different
kind of proof than a live comparison. Instead:

`test/fixtures/gen_places.py` **imports find_vendors.py v3 and calls its real
`parse_place()` and `vendor_passes()`** over 1,200 generated Places records —
weighted toward the edges: missing ratings, absent names, no-ZIP addresses,
subdomains of blocked hosts, lookalike domains, every state-filter combination.
The expected values are not something I wrote down. They are what your CLI
decides.

The TypeScript then runs the same records and every field is compared: name,
state, domain, rating, reviews, verdict, **and the rejection reason string**.

```
ok - port equivalence with find_vendors.py v3   (1,200 cases)
ok - suffix blocklist (v3 L620 — the A4 fix)
ok - domain extraction
ok - state resolution
ok - query building (v3 L529)
ok - DELIBERATE DIVERGENCE: schemeless websiteUri
```

Regenerate any time v3 changes:

```bash
python3 test/fixtures/gen_places.py path/to/find_vendors_v3.py \
  > test/fixtures/places_cases.json
```

### The one divergence, pinned rather than hidden

Exactly one difference across 1,200 cases: a **schemeless** `websiteUri`.

`urlparse('acme.com').netloc` is `''` in Python, so v3 reports **no domain**.
That isn't cosmetic — `domain` drives the blocklist, franchise de-duplication
and own-domain email classification. An empty domain means **a schemeless
lead-gen URL skips the blocklist entirely**.

We resolve the host instead. Google's `websiteUri` always carries a scheme so
it's theoretical today, but it's a real behavioural difference, so there's a
test that asserts both sides — including the security consequence. If either
implementation changes, it fails.

---

## Two bugs the tests caught

**1. Budget reservation ignored pagination.** `start_sweep_job` reserved
`town_trades x templates`. Every Places result *page* is a separately billed
call, so the real cost is `town_trades x templates x max_pages`. At
`max_pages=3` a job needed three times what it reserved.

The sweep respects the granted number, so the failure was under-spend rather
than over-spend — jobs quietly stopped a third of the way through and looked
like they'd run out of work. Still wrong, and it would have **invalidated the
Day 4 templates-vs-pages measurement**, because the paginated arm would have
silently covered a third as many town-trades. Migration 012 fixes it, rounds
down to whole town-trades, and hands the remainder back to the month.

**2. `revoke ... from authenticated`** — a Supabase role that doesn't exist in
the self-hosted schema, pasted over from the old migration set. Caught
immediately because the harness applies every migration.

---

## What it does

`npm run sweep` drains town-trades off the priority queue:

```
npm run sweep -- --dry-run          plan and cost, spends nothing
npm run sweep -- --limit 5          five town-trades, for a pilot
npm run sweep -- --templates 2 --pages 1
```

It prints the plan before spending — pending queue depth, budget used and
remaining, queries per town-trade, how many town-trades that affords — then a
live line per town-trade, then a summary with **the rejection breakdown** and
the measured yield against the planning estimate of 6.

Two invariants, both provable rather than asserted, because the test's fake
Places API counts every call:

- **Nothing reaches Google without `reserve_query_budget()` granting it.**
  Test: with a budget of 7 and 6 town-trades pending, exactly 7 calls are made
  and the ledger agrees.
- **A town-trade is never re-searched.** Test: run it twice; the second run
  makes zero calls. Google charges full price for identical results and the
  `place_id` upsert would silently discard them.

Also tested: 3 pages really does triple the calls; a shallow 2-of-7 pass leaves
the row `deferred` for later deepening; vendors upsert without duplicating;
one crawl queued per domain; rejections persisted on the job with reasons; and
a 403 fails the job **once**, with the decoded "tick Places API (New)" message
stored in `search_jobs.error` rather than retried across every town.

---

## Ported from v3

- `build_queries` (L529) — templates from the database, `{city}` carries the
  state, no `{state}` token
- `parse_place` (L601) — `addressComponents` for state, ZIP regex fallback
- `vendor_passes` (L626) — the CLI's exact order, so the *first* failing check
  is what lands in the rejections counter
- `domain_blocked` (L620) — suffix matching
- Field mask (L85) verbatim, `nextPageToken` pagination, retry with backoff on
  429/5xx, the CLI's error decoding

Franchise branches: the brief says keep every row and dedupe at query time, so
all are stored — but only **one crawl per domain per job** is queued. No lost
data, no budget spent fetching the same website twice.

---

## Day 4

Crawler, MX validation, email classification into `kind`/`confidence`. Then the
first deploy since Day 2, and **a real search on Fargo–Moorhead** — 20
town-trades already queued, ~$0 inside the free tier.

That run answers the question the whole cost model rests on: how many qualified
vendors per town-trade, how many publish an email, and whether pages beat
templates.

**Nothing needed from you before then.** The key is already on the box.

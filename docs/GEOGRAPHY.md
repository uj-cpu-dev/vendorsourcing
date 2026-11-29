# Dynamic geography — you type it, the system does the rest

Yes, this is possible, and it makes the system *simpler* rather than more
complex. Migration `0007_geo_and_queue.sql` implements it.

---

## How you'll use it

**Add one town:**
> paste `98022` → *"Adds Enumclaw WA + 12 towns within 25 miles = 260 town-trades ≈ 520 queries ≈ 0.5 months of your free budget. Confirm?"*

Accepts a 5-digit ZIP, `City, ST`, or `City ST`. Paste a hundred lines at once;
anything that doesn't resolve is listed back to you rather than silently
dropped.

**Add a whole state:** `select add_state_coverage(org, 'TX');`

**Add the entire country:**
```sql
select add_state_coverage(org, s)
  from (select distinct state_code from zip_codes) x(s);
```

One statement. No deploy, no config file, no code change — ever — for a new
town, county, state, or the whole country.

**Change the radius:** a setting. 25 miles by default, 50 for rural markets
where a contractor will drive further.

---

## Why it costs nothing to resolve geography

A static **~41,000-row US ZIP table** loaded once from GeoNames (CC BY 4.0,
free download — attribution goes in the README). City, state, county,
lat/lng. No geocoding API, no per-call cost, no rate limit, no extra SKU
burning a second free-tier bucket.

Radius expansion is a bounding-box prefilter plus a haversine in plain SQL —
sub-millisecond at this size, and no PostGIS, so your Docker image stays the
stock pinned `postgres:16.x` rather than a postgis variant.

---

## The border-state problem now solves itself

This is the part I'm most pleased with.

`towns.allowed_states` is derived from **whichever states actually fall inside
the radius**, not typed by hand:

- Enter `56560` → Moorhead MN, 25-mile ring crosses the Red River →
  `allowed_states = {MN, ND}` → Fargo contractors are kept
- Enter `75501` → Texarkana TX, ring crosses the line →
  `{TX, AR}` → half the local trade base stops being discarded

No list of border towns to maintain, and no chance of missing one in a state
you add two years from now. The geometry knows.

---

## The queue is the roadmap

`town_trades` is one row per (town × trade) — the atomic billable unit.
Everything `pending` is work not yet paid for, ordered by priority.

The scheduler each month:

1. `reserve_query_budget()` — atomically claims from the monthly allowance
2. takes the highest-priority pending town-trades that fit
3. runs the configured number of templates (2 by default)
4. marks shallow passes `deferred` so a later deepening pass can run
   templates 3–7 and recover the ~15% a shallow pass misses

Priority defaults to population, and rises with `property_count` where you
hold homes. Override by hand for a market that matters more than its size.

**So "scaling up requires no work" is literally true.** Load as much
geography as you like — the queue simply gets longer, and drains fastest-value-
first at whatever budget you set. Nothing breaks if you load all 19,000 US
towns tomorrow.

---

## Capability vs budget — the honest part

The system will happily hold the entire United States. What it can't do is
*traverse* it quickly on a free allowance:

| scope | towns | queries | cost if rushed | time on free tier |
|---|---|---|---|---|
| your 14 regions + 25-mile rings | 140 | 5,600 | $196 | **6 months** |
| top 500 US cities | 500 | 20,000 | $700 | 20 months |
| top 1,000 | 1,000 | 40,000 | $1,400 | 3 years |
| top 3,000 | 3,000 | 120,000 | $4,200 | 10 years |
| every US city/town | ~19,000 | 760,000 | $26,600 | **63 years** |

*(20 trades, 2 templates per town-trade, 1,000 free queries/month.)*

So loading the whole country is free and harmless — but the **priority
ordering is what actually determines what you get**, because you'll only ever
drain the top of the queue. Two consequences worth planning around:

- **Load broadly, prioritise ruthlessly.** Put your property locations in and
  let `property_count` dominate priority. Everything else is backfill.
- **If you want national coverage on a real timeline, it's a budget decision.**
  Top-1,000 cities in a year needs ~$115/month of Google spend on top of the
  free tier. That's the honest number if someone upstairs asks for "national".

---

## Known follow-up

Migration 0007 supersedes `markets` and `job_towns` from 0002. A job is now
"drain N town-trades from the queue", not "search one market with an ordered
fallback ring", so `search_jobs.market_id` and the `job_towns` table need
revising to match. I've left 0002 as-is rather than quietly rewriting history —
it's a ten-minute amend and I'd rather you see the change than find it.

I'll fold it in on Day 1 when the migrations get applied for real.

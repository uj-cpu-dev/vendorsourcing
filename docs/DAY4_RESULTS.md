# Day 4 — the first real search · results

**83 real contractors, 33 verified addresses, in under two minutes, for $0.00.**

Everything below is measured on live Google and live contractor websites. The
two numbers the whole cost model rested on are no longer estimates.

---

## The measurements

| | my estimate | measured | |
|---|---|---|---|
| qualified vendors per town-trade | 6.0 | **10.4** | +73% |
| publish rate (sites with an address) | 50% | **60%** | +20% |
| pages fetched per crawled site | ~11 | **12.1** | +10% |
| crawl throughput @ concurrency 20 | — | **38 sites/min** | |

### What that means for 1,000/month

At 2 templates × 1 page, the free 1,000 queries buy **500 town-trades a month**:

| scenario | emails/month | |
|---|---|---|
| planned (6 / 50%) | 1,500 | meets target |
| **measured, Fargo** | **3,120** | **3.1× target** |
| if smaller towns halve the yield | 1,560 | meets target |
| quarter of Fargo's yield | 780 | short |

It only misses below a quarter of Fargo's yield — towns of a few hundred
people, which now sort last. **Google cost: $0.00.**

---

## The pilot, in numbers

**Sweep** — 8 town-trades, 16 queries, 9.6 seconds:

```
269 places returned -> 83 qualified (31% pass the bar) -> 67 queued to crawl
```

Rejections, and what they tell you:

| reason | n | reading |
|---|---|---|
| review count below 25 | 62 | **your quality bar is doing almost all the filtering** |
| rating below 4.3 | 10 | |
| same domain already queued | 10 | franchise de-dup working |
| no website listed | 6 | |
| lead-gen directory | 1 | Google's results were mostly real businesses |
| **out of state** | **0** | **the border fix works on live data** |

That zero matters. Every Fargo ND vendor was kept under a `{MN,ND}` town.
Under the original CLI with `--state MN`, Moorhead would have looked like a
dead market and the entire Fargo trade base would have been discarded.

**Crawl** — 40 sites, 483 pages, 1.1 minutes:

```
24 with an email   16 contact-form only   33 addresses kept   2 dropped: no MX
HIGH 8   MEDIUM 7   LOW 18
89 noise rejections (assets, CDNs, placeholders)
MX cache: 12 hits, 23 lookups
```

---

## Three things worth carrying forward

**1. The MX check earns its place.** 2 of 35 addresses had no MX — 6% that
would have hard-bounced. At full rate that's ~178 bounces a month prevented.
That is precisely the sender-reputation damage rule 5 exists to avoid, and it
is now a measured number rather than a principle.

**2. Only 8 of 33 addresses were HIGH** — a named human on the company's own
domain. 18 were LOW, mostly Gmail. That is the real face of small contractors,
and it is the strongest evidence yet for the `Contact Name` gap: enriching the
~200 vendors you actually work with is worth more than another thousand
`info@` addresses. See docs/COSTS.md §5.

**3. Crawl throughput is the national bottleneck, not Google.** 38 sites/min
means 2.3 hours a month at your rate — but **44 hours for a 100,000-vendor
national harvest**. Concurrency 50 brings that to 18 hours, and that is the
number to revisit before going national, not now.

---

## The gap your question exposed

> *if we want more emails, would we be able to edit rating, reviews and the
> like from the frontend?*

**Yes — the settings already exist.** `min_rating`, `min_reviews`, `max_crawl`,
`templates_per_pass`, `max_pages`, `service_radius_miles` and
`monthly_query_budget` all live in the `settings` table, and every job freezes
its thresholds at submit time. Day 7's New Search screen gets per-search
overrides; a Settings panel edits the org defaults. No schema work needed.

**But changing them today would not do what you expect.** A vendor that fails
the filter is currently **discarded, not stored**. So lowering `min_reviews`
from 25 to 15 tomorrow would not surface the 9 Fargo contractors that just
missed — the town-trade is marked done and will not be re-claimed, and
re-searching costs the queries again.

### Recommendation: store every vendor, filter at query time

Exactly the reasoning the brief already applies to franchise de-duplication —
*"deduplicate by domain at query time, not by deleting rows."*

| | rows | disk |
|---|---|---|
| your pilot | 269 instead of 83 | ~0 MB |
| one month at measured rate | 16,853 | ~7 MB |
| a year | 202,236 | ~81 MB |
| 100k-vendor national harvest | 324,096 | **~130 MB** |

The volume is at 1% of 30 GB. **3.2× the rows for filters that become instant,
free and retroactive across everything you have ever seen.**

What it changes:
- `vendors` gains a `qualified` boolean and `reject_reason`; `vendors_deduped`
  filters on it, so today's queries behave identically
- lowering a threshold becomes a `WHERE` clause instead of a re-search
- the rejection breakdown becomes queryable history rather than a log line —
  you could ask "how many vendors would 20 reviews give me?" before spending
- crawling is unaffected: only qualifying vendors are ever queued, so no extra
  fetches

What it costs: `vendors` stops meaning "vendors we want" and starts meaning
"everything Google showed us". Every query that does not go through
`vendors_deduped` needs `where qualified`.

I would do this first thing on Day 5, before the REST API is written against
the current shape.

---

## Skipping the pages-vs-templates test

It was going to decide whether `MAX_PAGES=3` beats more templates. At 3,120
emails/month against a 1,000 target, **you do not need the extra coverage** —
and pagination triples the query cost to buy it. Staying at 2 templates × 1
page keeps Google at $0.00.

Worth running later if you go national and the queue outlasts your patience.
Not worth $0.60 and a detour today.

---

## Where things stand

Days 1–4 complete. **The pipeline works end to end on real data**, and the
business case is measured rather than projected.

Remaining: REST API + SSE (Day 5), frontend (Days 6–7), hardening and handover
(Day 8).

Budget used this month: **48 of 1,000 free queries.**

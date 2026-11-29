# Day 4 — Crawler + MX · complete

**102 assertions passing**, clean-room verified: unzip → `npm ci` → build →
full suite. Ready to deploy and run the first real search.

---

## The gate: a second differential test

`gen_emails.py` imports v3 and calls its own `syntax_ok()`, `is_noise()` and
`classify()` over **1,233 cases** — every local-part shape (`no-reply`,
`no.reply`, `customer.service`, `123`, `a`, `hero.jpg`, `logo@2x`), every
domain class (own, subdomain, lookalike, free, disposable, noise, blocked,
asset-extension), against three different site domains.

Passed on the first run. No divergences.

Combined with Day 3's 1,200 Places cases, **2,433 records now assert that this
port agrees with your CLI** — not on the happy path, on the edges.

---

## What the tests measured, not assumed

The crawl tests count every fetch, so the cost model is observed:

| behaviour | measured |
|---|---|
| named address on page 1 | **1 page**, stops immediately |
| `info@` only | **14 pages** — walks the whole list looking for a HIGH |
| HIGH found on page 3 | **3 pages**, stops there |
| vendor with no website | **0 pages** |
| two vendors on one domain | **1 DNS lookup** |
| second run over the same rows | **0 fetches** |

That second row is the dominant cost of a sweep. Most small contractors publish
only `info@`, so most vendors cost 14 fetches rather than 1 — roughly 7× v1.
It's v3's deliberate choice: keep looking for a named human. Worth knowing
before you watch a national crawl take all night.

---

## One real bug caught

**`UPDATE ... RETURNING` has no ordering guarantee.** The claim query orders by
rating and reviews, which correctly decides *which* rows are taken — but the
rows came back in arbitrary order, so within a batch the crawl order was
random.

That matters because the job stops when the email target is met: order decides
which vendors actually reach your sheet. A test asserting "the highest-rated
vendor is crawled first" caught it. Now sorted explicitly in JS after claiming.

---

## Ported from v3

- **`classify()`** (L714) with the order intact — the free-provider check
  precedes the role check, so `info@gmail.com` is `free`/LOW, not `role`
- **`syntax_ok()`** (L658) — length limits, dot rules, alphabetic TLD, charsets
- **`is_noise()`** (L685) — `@2x`/`@3x`, asset extensions on *both* halves,
  placeholder locals, digit-only, length < 2
- **`evaluate()`** (L782) with its rejection precedence: noise before
  disposable, so `a@mailinator.com` reports as noise. Pinned by a test, because
  the reason string is what you read when a search under-delivers.
- **`harvest()`** (L833) — 14 contact paths, HIGH-confidence early exit, sleep
  after every fetch including failures, top 3 kept
- **MX** (L735) via `dns/promises.resolveMx`, cached in `mx_cache` with a
  30-day TTL

`strict_named` and `allow_free` are wired as `--strict` and `--no-free`.
**SMTP verification is deliberately not built** — v3's own warnings are the
reason: port 25 is usually blocked, ~20% false negatives from greylisting, and
an IP-reputation hit on the box that also serves your app is a bad trade.

---

## Two commands you now have

```bash
npm run sweep -- --dry-run --limit 8    # plan and cost, spends nothing
npm run sweep -- --limit 8              # ~16 Google queries
npm run crawl -- --limit 40             # free, just slow
```

Both print a rejection breakdown. `sweep` reports **qualified vendors per
town-trade** against the estimate of 6; `crawl` reports **publish rate**
against the estimate of 50%. Those two numbers are what the 1,000/month target
rests on, and after tomorrow they stop being my estimates.

---

## Next: deploy and measure

`docs/RUNBOOK_DAY4.md` — about 20 minutes, roughly **$0.70 of Google spend**,
almost certainly $0.00 against the free tier.

The step that matters most is §7: two sweeps, one with 7 templates × 1 page,
one with 2 templates × 3 pages, then compare `vendors_per_query`. Whichever
wins is how you run for the next several years, and it's one line in `.env`
either way.

Send me that table and I'll work through what it means for 1,000/month.

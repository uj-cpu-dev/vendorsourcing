# find_vendors.py v3.0 — what changed, and what it costs us

Supersedes PORTING.md. Line refs are to the v3 upload.

---

## The headline

**v3 abandons ranking-and-deleting in favour of classifying-and-keeping.** The
docstring (L20–42) makes the argument explicitly:

> Deleting every role address to "protect deliverability" removes roughly 75%
> of genuine small-contractor emails while preventing almost no bounces,
> because the MX check already catches the addresses that actually fail.

That's correct, and it invalidates the model I built. My `rank_score`
(`100 - 50*own - 10*generic`) exists to pick one winner and bury the rest. v3
grades every address and hands the judgement to you.

Everything below follows from that, plus one change that costs real money.

---

## 1. Pagination — read this before anything else

v3 adds `nextPageToken` support and **defaults `max_pages` to 3** (L276,
L1116). Each page is a separately billed Places call.

| | calls per town-trade | town-trades/month on the free 1,000 |
|---|---|---|
| 2 templates × 1 page | 2 | **500** |
| 2 templates × 3 pages | 6 | **166** |
| 7 templates × 1 page | 7 | 142 |
| 7 templates × 3 pages | 21 | **47** |

Our entire budget model assumed one page. At the v3 default we get **a third**
of the coverage per month.

**But it may be the better trade.** Page 2 of `"plumber in Ashburn, VA"` almost
certainly overlaps page 1 less than template 2 (`"residential plumber near
Ashburn, VA"`) overlaps template 1 — the seven phrasings were always going to
return substantially the same twenty businesses. If that holds, pagination buys
more unique vendors per billed call than extra templates do.

Nobody knows which is true without measuring. **Day 9's pilot becomes a 2-D
grid — templates × pages — rather than a single recall curve.** That is now the
single highest-value measurement in the project, because it sets the ratio you
run for years.

Also note L1063 says *"against 5,000 free per month"*. That's the **Pro** SKU
allowance. This field mask requests `rating`, `userRatingCount`,
`nationalPhoneNumber` and `websiteUri`, all of which are **Enterprise**
triggers — so the real allowance is **1,000/month**. The script is
optimistic by 5×; our budget ledger is right.

---

## 2. Email classification replaces ranking

`classify()` (L714–729) returns `(kind, confidence)`, evaluated **in this
order** — the order matters:

| test | kind | confidence |
|---|---|---|
| local in `UNDELIVERABLE_PREFIXES` | `system` | **REJECT** — dropped |
| domain in `FREE_EMAIL_DOMAINS` | `free` | LOW |
| local in `ROLE_PREFIXES`, on own domain | `role` | MEDIUM |
| local in `ROLE_PREFIXES`, off domain | `role` | LOW |
| named, off domain | `named` | LOW |
| named, on own domain | `named` | **HIGH** |

Because the free-domain check precedes the role check, `info@gmail.com` grades
as `free`/LOW, not `role`. Worth preserving exactly.

`on_domain` is now a proper suffix test — `domain == site or
domain.endswith("." + site)` (L718) — replacing v1's substring containment,
which counted `notacme.com` as own-domain for `acme.com`. **That's the A6 bug
from PORTING.md, fixed upstream.** You'd previously chosen to preserve it; v3
overrules, correctly.

Only genuinely dead mailboxes are hard-rejected: `noreply`, `donotreply`,
`mailer-daemon`, `postmaster`, `abuse`, `bounce`, `unsubscribe` and similar
(15 prefixes, L121–125). Checked both raw and with `-`, `_`, `.` stripped, so
`no-reply` and `no.reply` are caught.

Two new user switches: `strict_named` discards role addresses entirely (the
wizard warns it "loses ~75% of contractors"), and `allow_free` keeps or drops
Gmail/Yahoo. Both default to the permissive setting.

**Schema impact:** `vendor_emails.rank_score` is the wrong shape. It needs
`kind` and `confidence` columns. `rank_score` can survive as a derived sort key
so existing indexes and the `vendors_ranked` view keep working.

---

## 3. Blocklist: bigger, and now suffix-matched

17 → **39 domains**, and `domain_blocked()` (L620–623) matches
`domain == b or domain.endswith("." + b)`.

**That's PORTING.md A4 fixed upstream too.** `pro.angi.com` is now correctly
blocked. You'd chosen to preserve the exact-match behaviour; v3 overrules.

Additions are mostly real-estate portals (`zillow`, `realtor`, `redfin`,
`trulia`), job boards (`indeed`, `glassdoor`, `ziprecruiter`), search engines
and the rest of social. One removal: `bark.com`. I'd treat that as an oversight
rather than a decision — say the word and I'll keep it.

**`NOISE_DOMAINS` is now a separate 32-entry set** (L109–118) for CDN and
analytics domains that leak into page text. This is the distinction I flagged
in PORTING.md A3 — noise terms reject an *address*, the blocklist rejects a
*vendor* — now formalised upstream. `squarespace.com`, `godaddy.com` and
`wixpress.com` are correctly on the noise list, not the blocklist.

Plus `DISPOSABLE_DOMAINS` (24) and `FREE_EMAIL_DOMAINS` (25), both new.

---

## 4. The crawl got much more expensive

v1 stopped at the **first page yielding any address**. v3 stops only when it
has a **HIGH-confidence** one (L850):

```python
if found and found[0].confidence == "HIGH":
    break
```

Most small contractors publish `info@` and nothing else. Those vendors now walk
all **14** contact paths (up from 11) at 1 second each, instead of stopping
after one or two.

Rough effect: average fetches per vendor goes from ~1.5 to ~11, so **~7× the
crawl time**. At concurrency 20 that's roughly 14 s per vendor, ~20 hours for
100,000 vendors instead of ~3. Still an overnight job on our box, but no longer
a rounding error — and it argues for raising `CRAWL_CONCURRENCY` once we
measure real hit rates.

v3 also sleeps after *every* fetch including failures (L854), where v1 skipped
the sleep on an empty response, and keeps the top **3** addresses rather than 2.

---

## 5. Genuinely better, adopt as-is

- **State from `addressComponents`** (L592–598) — reads
  `administrative_area_level_1.shortText`, falling back to the ZIP regex. This
  is a cleaner fix than the trailing-`, ST` fallback I wrote on Day 1, and it
  resolves the same bug. **Adopt v3's, drop mine.**
- **`syntax_ok()`** (L658–677) — real validation: local ≤64, domain ≤253, no
  leading/trailing dots, no `..`, alphabetic TLD ≥2, explicit charsets.
- **`is_noise()`** (L685–711) — `@[123]x\b` for retina images, asset extensions
  checked on *both* halves of the address, placeholder locals, digit-only
  locals, length < 2. Far better than v1's single regex.
- **Retry with backoff** — `Retry(total=3, backoff_factor=1.5)` on 429/5xx,
  plus explicit 429 handling with a 5 s pause (L579–582).
- **Rotating User-Agents** (L160–167) and fuller browser headers.
- **`REJECTIONS` counter** — every discard is tallied by reason and printed at
  the end (L980–986). This is the best new idea in the file for our purposes:
  it turns "the search underdelivered" into "412 addresses were dropped, 380 of
  them for no MX". **It should become a first-class UI surface**, not a
  console print.

## Defaults that moved

| | v1 | v3 |
|---|---|---|
| `min_reviews` | 25 | **15** |
| `max_crawl` | 120 | **150** |
| `emails_only` | False | **True** |
| `max_pages` | — | **3** |

---

## What this changes in our build

**Nothing about Day 2.** Auth is orthogonal. We proceed.

**Migration 011**, small, before the worker exists:

```sql
alter table vendor_emails
  add column kind       text check (kind in ('named','role','free')),
  add column confidence text check (confidence in ('HIGH','MEDIUM','LOW'));
-- rank_score stays as a derived sort key so vendors_ranked keeps working

alter table search_jobs
  add column max_pages    int  not null default 1,   -- NOT v3's 3; see §1
  add column strict_named bool not null default false,
  add column allow_free   bool not null default true,
  add column smtp_verify  bool not null default false,
  add column rejections   jsonb not null default '{}';

-- blocklist becomes suffix-matched; noise/role/free/disposable/undeliverable
-- move in as reference tables so they are tunable without a deploy
```

I'd set `max_pages` default to **1**, not v3's 3, until the pilot says
otherwise. Tripling spend on an untested assumption is the wrong default; it's
one number to change afterwards.

**Days 5–6** absorb the rest: classification, suffix matching, the five new
reference sets, `syntax_ok`, `is_noise`, retry/backoff, UA rotation, pagination,
and the HIGH-confidence crawl exit.

**Day 9's pilot** changes shape — a templates × pages grid, and a measurement
of what fraction of vendors ever yield a HIGH address, since that number
determines the real crawl cost.

**SMTP verification: I'd leave it out of v1 of the app.** The script's own
warnings are the reason (L441–449) — most hosts block port 25, ~20% false
negatives from greylisting, blacklist risk, 5 s per address. On a box that also
serves your app, an IP-reputation hit is a bad trade. It's a checkbox we can
add later, and ZeroBounce on the exported list is the better answer.

---

## The wizard is your New Search screen

v3's guided setup maps almost one-to-one onto the UI we'd planned, which is
useful confirmation that the screen is the right shape:

| wizard step | UI |
|---|---|
| trade | trade picker |
| city + state, validated against `STATE_CODES` | coverage picker (we resolve from ZIP) |
| fallback towns, `;`-separated, state auto-appended | ordered town list |
| target emails | target field |
| rating / reviews / max_crawl / max_pages | threshold controls |
| strict / free / emails-only | email handling toggles |
| SMTP verify + warnings | deferred |
| **`confirm_plan()` — worst-case call count** | **`estimate_coverage()`, already built** |
| `progress()` bar | SSE job progress |
| `report()` grades + rejections | results panel |

Two things the app does that the script can't: it never re-searches a
town-trade it has already done, and `reserve_query_budget()` makes overspend
structurally impossible rather than advisory.

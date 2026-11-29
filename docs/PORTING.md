# Porting `find_vendors.py` — reconciliation

Line references are to the uploaded script.

---

## A. Things my first pass got wrong

Corrected in the migrations. Listed because each one changes results.

**A1 — I invented per-trade query templates.**
`build_queries` (L172) uses **one** shared set of seven phrasings for every
trade. I had written bespoke HVAC and roofing variants. All six trades now
seed identically to the CLI.

**A2 — `{city}` already contains the state.**
The CLI is called with `--city "Ashburn, VA"` and interpolates it whole, so
the query Google sees is `plumber in Ashburn, VA`. I had split `{city}` and
`{state}` into separate placeholders, which produces different query strings
and therefore different Places rankings. There is now no `{state}` placeholder;
the worker composes `"<town>, <ST>"` first.

**A3 — I padded the blocklist.**
`BLOCKED_DOMAINS` (L74) has exactly 17 entries. I had added ten of my own
(`x.com`, `indeed.com`, `craigslist.org`, `google.com`, `business.site`,
`wixsite.com`, `godaddysites.com`, `manta.com`, `superpages.com`,
`sites.google.com`). Every one of those would have dropped vendors the CLI
keeps. Removed.

Worse, I had promoted `wixpress`, `godaddy` and `squarespace` from
`EMAIL_NOISE` (L88) to the domain blocklist. Those are two different
mechanisms: noise terms reject a scraped *address*, the blocklist rejects a
*vendor*. Conflating them would have silently discarded every contractor
hosting on Squarespace.

**A4 — Blocklist matching is exact, not suffix-based.**
`v.domain in BLOCKED_DOMAINS` (L258) is a set membership test against the
netloc with one leading `www.` stripped. My architecture doc claimed subdomain
matching. `pro.angi.com` passes the CLI's filter. I've kept the CLI's
behaviour — see D2 for whether you want that fixed.

**A5 — Email ranking has four tiers, not three.**
`rank()` (L299) returns `(own, generic)` sorted ascending, which is:

| | tier | example |
|---|---|---|
| 100 | named on own domain | `dave@acmeplumbing.com` |
| 90 | role on own domain | `info@acmeplumbing.com` |
| 50 | named off domain | `daveplumbing@gmail.com` |
| 40 | role off domain | `info@gmail.com` |

The brief describes three tiers ("named > generic > off-domain"), which
collapses the bottom two. The CLI ranks a *named* Gmail above a *role* Gmail.
Stored as `100 - 50*own - 10*generic`, preserving the CLI's ordering exactly.

I had also invented a `-20` penalty for addresses found in page text rather
than a `mailto:` link. The CLI concatenates both sources before ranking and
does not care which one an address came from. Penalty removed; `from_mailto`
is metadata only and is excluded from the view's ORDER BY.

**A6 — `own` is a substring test, not equality.**
`site_domain in dom` (L301). So `acme.com` counts `mail.acme.com` as
own-domain — intended — and also `notacme.com` — not intended. Ported as-is.
See D2.

**A7 — There is no website-presence filter.**
`passes_filter` (L253) never checks `websiteUri`. Vendors with no website are
kept, crawled (consuming `max_crawl` budget at L554), and annotated
`no website listed`. `--emails-only` filters at *output* time (L572), not
search time. My pipeline doc had it as filter step 4. Removed.

**A8 — Filter order.**
Actual order (L253–266): name → blocked domain → state → rating → reviews.
I had rating and reviews first. The result set is identical, but the
*rejection reason* logged to the job feed differs, and that feed is what you
read when a search under-delivers.

**A9 — Crawl order is best-first.**
L549: `sorted(key=(rating, reviews), reverse=True)`. I had ordered the crawl
queue by host for politeness batching. Since the job halts the moment the
target is met, claim order decides *which* vendors reach the sheet — ordering
by host would have filled the sheet with whoever happened to be enqueued
first. `crawl_queue` now carries `pri_rating` / `pri_reviews` and claims in
the CLI's order.

**A10 — Thresholds.**
CLI defaults are `target 20 / rating 4.3 / reviews 25 / max_crawl 120`.
I had `25 / 4.0 / 10 / 150`. Corrected. Added `no_crawl` for `--no-crawl`.

**A11 — Contact paths.**
Eleven, in order (L81): `""`, `contact`, `contact-us`, `contactus`, `about`,
`about-us`, `get-a-quote`, `request-service`, `quote`, `estimate`, `schedule`.
I had seven, two of which (`request-a-quote`, `free-estimate`) do not exist in
the CLI, and I had missed five that do.

**A12 — The crawl stops at the first page that yields an address.**
L325–328: on a hit it takes `emails[:2]` and returns immediately — remaining
paths are never fetched. It is not a full-site sweep. It also only sleeps
*between* fetches that fail to produce a hit (L329), and skips the sleep
entirely when a fetch returns nothing (L323 `continue`). Worth preserving:
it's most of why the crawl is affordable.

---

## B. Behaviour the schema now encodes

- **State parse** (L139): `,\s*([A-Z]{2})\s+\d{5}` against the formatted
  address. A ZIP is required — an address without one yields `""`, and L260
  then *skips* the state check. Out-of-state results survive when the address
  is unparseable. Deliberate in the port.
- **Rating default** (L123, L243): missing rating becomes `0.0`, so any
  `min_rating > 0` drops it. Matches my original note.
- **Service Area** (L143): `parts[-3]` + first token of `parts[-2]`.
  `"123 Main St, Ashburn, VA 20147, USA"` → `"Ashburn, VA"`. This is a derived
  CSV column, not a stored one.
- **MX** (L342): `dns.resolver.resolve(domain, "MX", lifetime=5)`, cached per
  domain, non-empty answer required. `Deno.resolveDns` maps cleanly. The
  `HAVE_DNS → return True` fallback (L343) has no Deno equivalent and is
  dropped — MX checking is never skipped server-side.
- **Notes** are machine-generated (`email found on <url>`, `MX ok`,
  `dropped <addr> (no MX)`, `NO EMAIL PUBLISHED - use contact form: <url>`).
  They now live in `vendors.system_notes`, separate from the user-editable
  `outreach.notes`, so an edit can't be clobbered by a re-run. The CSV Notes
  column joins both with `" | "`.

---

## C. Where the brief overrides the script

Flagging rather than silently picking.

**C1 — Franchise dedup.** The CLI drops branch listings at ingest via
`seen_domains` (L533) — they are never recorded. The brief says dedup by
domain *at query time, not by deleting rows*. Following the brief: all
branches are stored, `vendors_deduped` filters `domain_rank = 1`. **Effect:**
the app stores strictly more vendors than the CLI would. Sheet output matches;
the underlying table does not.

**C2 — Number of addresses kept.** The CLI truncates to `emails[:2]` (L326).
The brief says store all found addresses and surface the best. Following the
brief: all are stored, the view surfaces rank 1. No output difference.

---

## D. Decisions taken

**D1 — CSV header stays `# Reviews`. DECIDED.**
Matches `TRACKER_COLUMNS` (L105) so *Append to current sheet* (L602) lines the
columns up against the existing tracker. The brief's `Reviews` is not used.

`Status` likewise exports the CLI's display strings — the `not_contacted`
enum is mapped back to `"Not contacted"` on the way out, so the DB stays
normalised and the sheet stays compatible.

**D2 — Fix the state check only. DECIDED.**

*Fixed.* `Vendor.state` (L139) requires `ST NNNNN` and returns `""` otherwise,
and L260 then skips the state test entirely — so a VA vendor passes a
`--state MD` filter whenever Google omits the postcode. Confirmed by running
the script's own `passes_filter`. The port adds a fallback that reads a
trailing two-letter code:

```
  primary   ,\s*([A-Z]{2})\s+\d{5}
  fallback  ,\s*([A-Z]{2})\s*(?:,\s*(?:USA|US))?\s*$
```

Verified against nine address shapes: ZIP present, `"Ashburn, VA, USA"`,
`"Ashburn, VA"`, `", VA, US"`, DC, MD, and a no-state string that still
yields `""`. An address with no recoverable state still skips the check, as
before — the fix narrows the hole rather than changing filter semantics.

*Preserved as-is, deliberately.* Exact-match blocklisting (A4) still lets
`pro.angi.com` through, and the substring own-domain test (A6) still counts
`notacme.com` as own-domain for `acme.com`. Both documented in
`0006_seed.sql` so nobody "tidies" them later.

## E. Still open

**E1 — `businessStatus` is requested but never used.**
It's in `FIELD_MASK` (L70) and read by nobody. Want `OPERATIONAL`-only
filtering, or was that deliberate? Costs nothing either way — it's already in
the mask.

**E2 — `--no-crawl` in the UI?**
`search_jobs.no_crawl` exists. Not in your four screens. Add a toggle on New
Search, or drop the column?

**D3 — `businessStatus` is requested but never used.**
It's in `FIELD_MASK` (L70) and read by nobody. Do you want
`OPERATIONAL`-only filtering, or was that deliberately left off?

**D4 — `--no-crawl` in the UI?**
Schema supports it. Not in your four screens. Add a toggle, or drop the column?

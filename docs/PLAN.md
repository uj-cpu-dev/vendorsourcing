# Five-day build plan

**Thu 13 → Wed 19 Aug 2026** (working days; weekend off)
**Done means:** you, logged in, running real searches against real Places
data, exporting a CSV that appends cleanly to your tracker. One organisation,
seeded by hand. Invite flow deferred.
**Split:** I write the code, you run it against your Supabase project and
review at each gate.

---

## Two things found while scheduling

### 1. `Deno.resolveDns` is a schedule risk, not a certainty

Your constraint 4 states Edge Functions provide `Deno.resolveDns`. Deno's own
docs list it as available on Deno Deploy, and MX is a supported record type —
so the constraint is probably right. But Supabase's docs say the Edge Runtime
"exposes the same APIs available in the Deno Deploy Runtime", which is a
documented *subset*, and there are reports of `resolveDns` being missing at
runtime in Deploy-hosted code even where docs imply support.

I'm not going to design five days around an assumption I can settle in twenty
minutes. **Day 1 opens with a spike**: deploy a four-line function that
resolves MX for a known-good domain against *your* project. Green, we proceed
exactly as specified. Red, the MX module swaps to DNS-over-HTTPS
(`dns.google/resolve?name=…&type=MX`, or Cloudflare's equivalent) — an
ordinary `fetch`, same caching, same `mx_cache` table, roughly thirty lines.

Either way the crawler calls `mxCheck(domain)` behind an interface, so this is
a one-file decision and cannot leak into the rest of the build.

### 2. Every search query bills at Google's most expensive tier

This one costs real money and your cost-estimate screen should say so.

Places API (New) bills each request at the **highest** SKU any requested field
belongs to. Your `FIELD_MASK` (L62) requests `rating`, `userRatingCount`,
`nationalPhoneNumber` and `websiteUri` — all four are **Enterprise** SKU
triggers. So every one of the seven queries per town bills at Text Search
Enterprise, roughly **$35 per 1,000 requests**, and the Enterprise free
allowance is the smallest of the three at about **1,000 calls/month**.

| search | queries | ≈ cost |
|---|---|---|
| 5-town market | 35 | ~$1.25 |
| 12-town market | 84 | ~$2.95 |
| 25-town market | 175 | ~$6.15 |

That is about **five 25-town searches per month** before the free allowance is
gone. Confirm the exact rate in your billing console — it varies by region and
drops in volume bands.

You cannot trim the mask: `rating` and `userRatingCount` drive the filters,
`websiteUri` drives the crawl, `nationalPhoneNumber` fills a CSV column. The
cost is inherent to the pipeline.

Two consequences for the build:

- Screen 1's estimate shows **dollars and remaining free allowance**, not just
  a query count. "175 queries" means nothing at 9pm on a Tuesday; "$6.15,
  ~340 free calls left this month" does.
- **Set a Google Cloud budget alert on day 1.** A bug that retries a town in a
  loop is a billing incident, not an error message. $25 is a sane first ceiling.

Website crawling costs nothing — `max_crawl` is a politeness and time cap,
not a money cap. Only Places queries bill.

---

## Do these now — everything else waits on them

Roughly 60–90 minutes, and they're the only hard blockers in the whole plan.

1. **Supabase project.** Create it, region `us-east-1`. Copy the project URL,
   `anon` key, and `service_role` key.
2. **Database → Extensions:** enable `pg_cron` and `pg_net`.
3. **Google Cloud:**
   - New project, **link a billing account** (this is the step that can stall
     on verification — start it first).
   - **Library → enable "Places API (New)"**. The service name must read
     `places.googleapis.com`. The legacy "Places API" is a different product
     and will not work.
   - **Credentials → API key.**
   - **API restrictions →** tick **Places API (New)**. The list shows "Places
     API" and "Places API (New)" as separate entries; you need the (New) one,
     and it only appears once the API is enabled in Library.
   - **Application restrictions → None.** The key is used server-to-server
     from an Edge Function; a referrer restriction will reject it.
   - **Budget alert at $25.**
4. Send me the Supabase project ref. The Places key goes in as a Supabase
   secret (`supabase secrets set GOOGLE_PLACES_API_KEY=…`) — **not** to me,
   and never into the repo.

Your CLI's error handler (L199–227) already decodes the three ways this
configuration goes wrong. I'm porting those messages into the Edge Function
verbatim, so if the key is misconfigured the app tells you which checkbox to
tick rather than returning a 403.

---

## Day 1 — Thu 13 · De-risk and foundation

**Me**
- Spike A: `Deno.resolveDns` MX against your project. **Decides the MX
  strategy before any crawler code exists.**
- Spike B: one live `searchText` with the exact field mask. Confirms key
  config, and shows you the real SKU line in billing within the hour.
- Apply all six migrations; verify RLS by querying as a second user in a
  second org and confirming zero rows.
- Seed your first market and one org/profile row.

**You** — the checklist above, then confirm you can sign in.

**Gate:** both spikes green, migrations applied, RLS proven to isolate. If
Spike A fails, MX moves to DoH and the plan does not slip.

---

## Day 2 — Fri 14 · Sourcing, server-side

**Me**
- `start-search`: JWT → org, validate market/trade, freeze thresholds, expand
  `job_towns`, return `job_id`. No network I/O.
- `search-worker` **Phase B**: query templates → Places → `passes_filter` in
  the CLI's exact order → upsert vendors → enqueue `crawl_queue` with
  `pri_rating` / `pri_reviews`.
- Port the state fix (ZIP regex, then trailing `, ST` fallback).
- **Golden-file harness**: run your Python CLI with `--no-crawl` and the Edge
  Function against the same trade and market, diff the qualified vendor sets.

**Gate:** identical vendor sets, modulo the state fix — which should surface as
*fewer* out-of-state vendors, and I'll show you exactly which ones dropped and
why. This is what "ported faithfully" has to mean; anything less is a claim.

---

## Day 3 — Mon 17 · Crawl, validate, run unattended

**Me**
- Phase A: 11 contact paths in order, first-hit-wins early exit, 1s inter-page
  delay, CLI `User-Agent`.
- Extraction: `mailto:` + page text, `EMAIL_NOISE`, length and `@`-count
  rules, normalise, rank `100 - 50*own - 10*generic`.
- MX via whichever module Day 1 chose, cached in `mx_cache`.
- Self-invoke chaining, `pg_cron` 60s stale-heartbeat net, cancel, zombie reap.
- Golden-file harness #2: same addresses, same rank order as the CLI.

**Gate:** a 25-town job runs to completion with the browser **closed**, and
stops early once the target is met. Check `job_towns` — unsearched towns must
read `skipped`, because that's your Google bill.

---

## Day 4 — Tue 18 · The app

**Me**
- Vite + React + TS + Tailwind, Supabase auth, protected routes.
- **Screen 1 New Search** — trade, market, thresholds, target, emails-only,
  live estimate in queries *and dollars*.
- **Screen 2 Job Progress** — realtime town/vendor log, running count against
  target, cancel.
- **Screen 3 Vendor Table** — sort, filter, inline edit of status/bid/notes,
  CSV export with `# Reviews` and the CLI's display strings.

**Gate:** you run a real search end to end in the browser and import the CSV
into your tracker with *Append to current sheet*. Columns line up or we fix it
before Day 5.

---

## Day 5 — Wed 19 · Markets, hardening, handover

**Me**
- **Screen 4 Markets** — CRUD, drag-reorderable fallback towns.
- README: local setup, the Google Cloud walkthrough above, deployment.
- `.env.example`, production deploy, secrets set.
- Hardening pass: `max_crawl` enforcement under concurrency, failure paths,
  a job that fails mid-crawl and resumes.
- Dress rehearsal: fresh market, real trade, start to CSV, timed.

**Gate:** you run it yourself, unaided, from a clean browser session.

---

## If a day slips

Cut in this order. Each line is genuinely optional for "you, sourcing
contractors on Wednesday":

1. **Markets CRUD (Day 5)** → seed markets with a SQL insert. Costs you a
   round trip to me per new market; costs the schedule nothing.
2. **Drag-reorder** → comma-separated text box. Ugly, identical behaviour.
3. **Inline editing** → read-only table plus CSV. You'd track outreach in the
   sheet for a week, as you do now.
4. **Realtime progress** → 3-second polling. Same information, less elegant.

Do **not** cut: RLS, the job queue, MX validation, or the golden-file diffs.
The first three are the constraints that make the app correct; the fourth is
the only evidence the port is faithful.

## What I'd watch

- **Day 1 Google billing verification** is the single external dependency with
  an unbounded tail. Start it before anything else. Everything from Day 2
  onward is blocked on a working key.
- **Contractor sites are hostile to crawlers** in ways that don't show up
  until volume: Cloudflare interstitials, JS-rendered contact pages, 403s on
  non-browser UAs. Your CLI already hits this and silently moves on (L281).
  Expect the app's hit rate to match the CLI's, not to beat it — roughly half
  of contractors publish an email, per your own note at L599.
- **The 7-queries-per-town fan-out is now tunable data.** If Day 2's golden
  diff shows heavy overlap between phrasings, dropping to four or five
  templates could cut your Google bill by a third at little cost to recall.
  Worth measuring once real numbers exist — not worth guessing at now.

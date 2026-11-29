# Edge Function Architecture

## Trust boundary

```
Browser (anon key, RLS-scoped)
   │  can: read own org's rows, insert search_jobs, edit outreach
   │  cannot: see the Places key, reach contractor sites, write vendor_emails
   ▼
Edge Functions (service_role key + GOOGLE_PLACES_KEY, both server-only secrets)
   │
   ├── Google Places API (New)   ── key never leaves this boundary
   ├── Contractor websites       ── no CORS constraint server-side
   └── Deno.resolveDns(…, "MX")  ── no DNS from a browser at all
```

Three of the five non-negotiables are enforced by this boundary alone. The
other two — never guessing addresses, and never over-searching — are enforced
in the schema (`vendor_emails.source_url NOT NULL`, no INSERT policy for
`authenticated`) and in `claim_next_town()` respectively, so they hold even if
the worker has a bug.

---

## Functions

### 1. `start-search` — synchronous, fast, user-invoked

Verifies the caller's JWT, reads `org_id` from their profile, then:

1. Validates the market and trade belong to that org (or is a global trade).
2. Inserts `search_jobs` with the thresholds **frozen** at submit time.
3. Expands the market into `job_towns`: position 0 = `primary_city`, then
   `fallback_towns` in array order. Every row starts `pending`.
4. Returns `{ job_id }`. Does no network I/O.

The cost estimate on the New Search screen (`7 × towns`) is computed
client-side from the same data, so what the user is quoted and what gets
queued cannot drift.

### 2. `search-worker` — the batch processor

One invocation does a bounded slice of work and returns. It is safe to run
concurrently with itself; every claim is `FOR UPDATE SKIP LOCKED`.

```
reap_stale_claims(job)          -- recover rows abandoned by a dead worker
if cancel_requested → mark cancelled, skip remaining towns, return

PHASE A — is there crawl work pending?
  claim_crawl_batch(job, 12)      -- BEST FIRST: rating desc, reviews desc
  for each vendor:
     for path in the 11 CONTACT_PATHS, in order:
        fetch; if no HTML -> next path, NO sleep
        extract mailto: hrefs + page-text matches, strip noise, rank
        if any found -> keep top 2, record source url, STOP THIS VENDOR
        sleep 1000ms
     MX-check each kept address (mx_cache first), drop those with no MX
     record_crawl_result(...)  → returns fresh job row
     if emails_verified >= target or sites_crawled >= max_crawl: stop

PHASE B — no crawl work, and target not yet met?
  claim_next_town(job)           -- returns null if target met / cancelled
  run the trade's 7 query templates for that town
  filter (see below), upsert vendors, enqueue crawl_queue rows
  mark town done

return { status, remaining, emails_verified }
```

Each invocation self-limits on both a wall-clock budget (~20s, well inside the
timeout) and the batch size, whichever comes first. A 25-town job is simply
many invocations; no single one is at risk.

**Politeness.** The CLI's delay is between successive page fetches on the same
vendor's site (L329), which is the same host by construction — so "1s between
requests to the same host" falls out of the port for free. Distinct vendors are
distinct hosts and need no delay between them. The CLI's `User-Agent` (L100) is
sent verbatim, and `max_crawl` caps total sites per job.

Note the crawl exits on the **first** page that yields an address, so a typical
vendor costs one or two fetches, not eleven. That early exit (L328) is most of
why this is affordable to run.

### 3. `search-cancel`

Thin wrapper over the `cancel_search_job` RPC — or call the RPC directly from
the client, since it is already `security definer` and org-checked. I'd drop
the function and call the RPC.

### 4. No `search-status` function

The frontend polls `search_jobs`, `job_towns` and `vendors_ranked` directly
through PostgREST. RLS already scopes them, so a status endpoint would be a
second copy of the same authorisation logic. Supabase Realtime on
`search_jobs` and `vendors` gives the live log and streaming results with no
extra server code.

---

## What drives the worker

This is the one open decision. Three options:

| | mechanism | pro | con |
|---|---|---|---|
| **A** | `pg_cron` every 10s → `pg_net` POST to worker | survives browser close; single source of truth | 10s floor on latency; needs `pg_cron` + `pg_net` |
| **B** | worker self-invokes on exit while work remains | no extra infra; near-zero latency between batches | a crash ends the chain until something restarts it |
| **C** | frontend re-invokes while polling | trivial | job dies when the tab closes — disqualifying |

Recommendation: **B as the primary driver, A as a 60s safety net** that picks
up any job whose `heartbeat_at` has gone stale. C is off the table; a 25-town
search outlives a browser tab.

---

## Filter pipeline (per Places result)

`passes_filter` order, verbatim from the CLI (L253). The order does not change
the result set — every clause is an AND — but it does decide which rejection
reason reaches the job feed, and that feed is what you read when a search
under-delivers.

1. name present
2. exact-match domain not in `blocked_domains` (not suffix-matched — see PORTING.md A4)
3. state — the one place the port deliberately diverges from the CLI: a ZIP-less
   address falls back to a trailing `, ST` rather than skipping the check.
   PORTING.md D2.
4. `rating >= min_rating` (missing rating reads as 0.0 → dropped)
5. `reviews >= min_reviews`

There is deliberately **no** website-present filter — vendors without a site
are kept, crawled, and annotated. `emails_only` filters at export, not here.

Then upsert on `(org_id, google_place_id)` — re-running updates, never
duplicates.

One `searchText` call returns everything the filters need, so there is no
Place Details call and no second SKU. Every request sends `X-Goog-FieldMask`
with the CLI's eight fields; an unmasked request is billed at the highest SKU.

---

## Deviations from the brief — please confirm

1. **`google_place_id` is unique per org, not globally.** A global unique
   constraint means the first org to source a contractor permanently blocks
   every other org from saving it, and their upsert would either fail or
   silently mutate another tenant's row. `unique (org_id, google_place_id)`
   keeps the stated re-run behaviour and is safe under RLS.

2. **Three tables the brief did not list.** `job_towns` and `crawl_queue` are
   what make a job resumable across invocations — constraint 3 cannot be met
   without durable per-item state. `mx_cache` is the "cache per domain"
   requirement, made durable because workers share no memory.

3. **`cancelled` added to the job status enum.** Screen 2 has a cancel button;
   without it, a cancelled job is indistinguishable from a failed one.

4. **`trades` and `blocked_domains` carry a nullable `org_id`.** NULL = global
   seed, set = org override. You asked for templates tunable without a deploy;
   this makes tuning tenant-safe.

5. **Views, not delete-based dedup.** `vendors_deduped` filters
   `domain_rank = 1`. Rows are never destroyed, matching "deduplicate at query
   time".

6. **`vendor_emails` has no INSERT policy for `authenticated`.** Only the
   crawler writes addresses, and `source_url` is NOT NULL. The rule against
   guessed addresses is therefore enforced by Postgres, not by convention.
   Users can delete a bad address, but cannot add one by hand.

## Port status

`find_vendors.py` has been reconciled against this schema — see **PORTING.md**
for the line-by-line mapping, the eleven corrections to my first pass, and four
open questions (CSV header text, two probable CLI bugs, and `businessStatus`).

Seeds in `0006_seed.sql` are now the CLI's actual values, not placeholders.

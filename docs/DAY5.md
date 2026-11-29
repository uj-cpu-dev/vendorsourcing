# Day 5 — REST API + live progress

**Built and tested in the sandbox. Not deployed.** Per the agreed cadence the
next deploy is when there is a UI to look at. Everything here is proven against
a real PostgreSQL with RLS on and the connection running as the `app` role —
not a mock.

**156 tests pass across 9 files** (43 of them new today).

---

## The endpoints

18 routes, replacing what PostgREST would have given us on Supabase — with the
advantage that each one can enforce a rule PostgREST cannot express.

### Vendors — the screen people live in

| Method | Path | Notes |
|---|---|---|
| GET | `/api/vendors` | filter, sort, paginate |
| PATCH | `/api/vendors/:id/outreach` | status, date, bid, notes |
| GET | `/api/vendors/export.csv` | exact tracker column order |
| GET | `/api/vendors/threshold-preview` | "what would a lower bar give me?" |

`GET /api/vendors` takes `q, trade, town, state, status, has_email,
confidence, min_rating, min_reviews, include, dedupe, sort, limit, offset`.

Three details that matter:

- **`include`** defaults to `qualified`, so the table looks exactly as it did
  before migration 014. `all` and `rejected` reach the vendors below the
  current thresholds that we now keep.
- **`dedupe`** defaults to true — one row per domain, so a franchise with 30
  Google listings is one line. It filters `domain_rank = 1` rather than
  deleting anything, per the brief.
- **`sort`** is looked up in a fixed map. `?sort=id;drop table vendors` is a
  400, and there is a test that asserts the table still exists afterwards.

Pagination is `limit`/`offset` with a hard cap of 200 per page, every filter
backed by an index. The CSV export pages the same query 1,000 rows at a time
rather than assembling a national export in memory.

### Coverage — you type it, the system does the rest

| Method | Path | Notes |
|---|---|---|
| POST | `/api/coverage/estimate` | prices a paste. Spends nothing |
| POST | `/api/coverage` | admin. Idempotent |
| GET | `/api/towns` | priority order |
| GET | `/api/coverage/by-state` | rollup |

Paste ZIPs or `City, ST`, one per line, up to 500. Anything that will not
resolve comes back **with the line that failed** rather than being silently
dropped — a paste of 200 towns where three are typos tells you which three.

### Jobs and the dashboard

| Method | Path | Notes |
|---|---|---|
| GET | `/api/jobs` | recent jobs + remaining work |
| GET | `/api/jobs/:id` | job + its town-trades |
| POST | `/api/jobs/sweep` | admin. Reserves budget, returns 201 |
| POST | `/api/jobs/:id/cancel` | admin. Refunds unspent budget |
| GET | `/api/jobs/:id/stream` | Server-Sent Events |
| GET | `/api/usage` | month vs the 1,000 target |

Starting a sweep does **not** run it in the request — it creates the job and
reserves the budget, and the worker drains the queue. A search is minutes of
work; that was true on Edge Functions and it is still true on EC2.

Budget exhaustion is a `409` whose message says *"It resets on the 1st."*

### Settings

| Method | Path | Notes |
|---|---|---|
| GET | `/api/settings` | values + valid ranges |
| PUT | `/api/settings` | admin. Range-checked |
| POST | `/api/settings/apply-thresholds` | admin. The retroactive one |
| GET | `/api/trades` | |
| PATCH | `/api/trades/:id` | admin |

---

## Answering your Day 4 question, end to end

> *"if we want more emails, would we be able to edit some of the values, like
> rating, reviews and the likes from the frontend?"*

Yes, and it now works retroactively and for free:

```
PUT  /api/settings              { "min_reviews": 15 }
  -> { "ok": true, "requalify_required": true,
       "hint": "Thresholds changed. POST /api/settings/apply-thresholds ..." }

POST /api/settings/apply-thresholds
  -> { "now_qualified": 9, "now_rejected": 0, "unchanged": 74, "queued": 9,
       "note": "9 vendors queued for crawling ... no Google cost." }
```

`PUT` alone deliberately does **not** change the vendor table. It tells you
there is a second step, because a settings screen that leaves the table
inconsistent with the settings that produced it is worse than one that asks.

There is a test that runs this whole flow over HTTP and then asserts
`/api/usage` still reports **zero queries used**. The vendors were already
paid for; lowering the bar must never re-buy them.

---

## Two real bugs this found

Both were the same shape as the Day 1–2 deployment failures: something that
looked done but had silently never taken effect. Both would have surfaced in
the browser on Day 7 with no useful error.

### 1. The API could not call its own functions

Migration 009 ran `grant execute on all functions in schema public to app`.
That only covered functions existing **at that moment**. Everything created in
011–014 got PUBLIC execute by default, and 012/013/014 then revoked that from
public *without granting it to app*.

So `start_sweep_job`, `requalify` and `requeue_newly_qualified` were callable
by nobody except the owner. The worker connects as owner, which is why Days 3
and 4 ran fine and nothing complained.

### 2. RLS assumed the API only reads

009's policies grant `app` SELECT on `search_jobs`, `job_town_trades`,
`crawl_queue`, `api_usage` and `town_trades`, with all writes going through the
worker's owner connection. That was correct when the API was four auth
endpoints. Day 5 makes the API start sweeps, add coverage and requeue crawls —
and every one failed with *"new row violates row-level security policy"*.

**The fix was not to loosen the policies.** Granting `app` blanket INSERT on
`api_usage` would let a bug — or a stolen token — mint query budget.

Migration 015 instead keeps the privileged functions owner-only and adds thin
`SECURITY DEFINER` wrappers that take **no org parameter**:

```sql
create function api_start_sweep(p_templates int, ...) returns search_jobs
language sql security definer set search_path = public, pg_temp as $$
  select * from start_sweep_job(api_org(), app_user_id(), p_templates, ...)
$$;
```

The org comes from `current_org_id()` — from the session's authenticated user —
so it cannot be spoofed by passing someone else's uuid. The wrapper is a
narrow, audited hole through the wall; the wall stays up. Default privileges
now also revoke execute from PUBLIC, so the next function added starts with no
access rather than inheriting this problem.

### And one budget leak

`cancel_job` set a flag and left the refund to the worker's `finish_job`. A job
no worker had picked up has no worker to do that, so its **entire grant was
stranded until the monthly reset** — precisely the budget the whole design
exists to protect. It now finishes and refunds such a job itself, and releases
its queued town-trades.

---

## Tenant isolation, tested rather than asserted

Every list endpoint is tested from three different tokens:

- **Admin at Acme** sees Acme's vendors.
- **Rival Realty's admin** sees only Rival's — the CSV export is asserted to
  contain no `Acme` at all.
- **The TX-scoped rep** sees the TX vendor and not the VA one, from the same
  org, because `current_state_scope()` is applied in the policy.

`PATCH`ing another org's vendor returns 404, not 403: RLS hides the row, so
"not found" is the honest answer and it leaks nothing about what exists.

---

## The CSV contract

Locked by a test that compares the header string exactly:

```
Company Name,Contact Name,Phone,Email,Source,Google Rating,# Reviews,
Service Area,Date Emailed,Status,Bid Amount,Notes
```

`Contact Name` exports blank — deliberately. We do not have it and we will not
invent it. `Service Area` follows the v3 script's rule (`parts[-3]` plus the
first token of `parts[-2]`), and quoting is tested against a note containing
both a comma and embedded quotes.

---

## What Day 7 plugs into

The frontend has no decisions left to make about data shape:

- **Coverage screen** → `POST /api/coverage/estimate`, then `POST /api/coverage`
- **New Search** → `POST /api/jobs/sweep`, then `GET /api/jobs/:id/stream`
- **Vendor table** → `GET /api/vendors` + `PATCH .../outreach` + `export.csv`
- **Dashboard** → `GET /api/usage`

The SSE stream emits `progress` (only when a town-trade completes, with the
last five results), `done`, and `error`, and closes itself after 30 minutes so
a forgotten tab cannot hold a connection open forever.

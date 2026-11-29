# Build schedule — Day 1 is Friday 14 August 2026

Ten working days, Fri 14 Aug → Thu 27 Aug. Weekends off.

**It grew from nine to ten.** Dynamic geography (0007) and the quota scheduler
are real features that weren't in the original scope, and they're worth a day.
I'd rather tell you that now than quietly compress and miss on day nine.

**Rhythm:** I build during the day and push. You review at the gate. Anything
that blocks me gets raised the same day, not the next morning.

---

## Before Day 1 — your side, today or tomorrow morning

Day 1 stalls without these. Item 1 is the one with an unbounded tail; start it
first.

1. **Google Cloud** — new project, **link billing** (verification can take
   hours), Library → enable **Places API (New)** (service name must read
   `places.googleapis.com`; the legacy "Places API" is a different product),
   Credentials → API key, **API restrictions → tick Places API (New)**,
   **Application restrictions → None**, budget alert at **$25**.
2. **AWS** — switch the account from the Free plan to the **Paid plan**. On the
   Free plan the account gets restricted when your $200 credits run out, and
   discovering that mid-crawl is a bad evening. Confirm region (I'd use
   `us-east-1`) and give me access.
3. **The full region list** — you said the 14 were one row per region. Send the
   rest. ZIPs alone are enough; the ZIP table resolves the rest.
4. **Optional but valuable:** a CSV of the 24,000 property addresses, or just
   city/state/ZIP. This drives `property_count`, which drives priority, which
   decides what gets searched first.

---

## Day 1 — Fri 14 Aug · Infrastructure

- VPC, **public subnet + security group, no NAT Gateway**, EC2 t4g.medium
  (Ubuntu 24.04), termination protection on.
- **Separate EBS gp3 volume for the database**, not the root volume.
- Docker Compose, **`postgres:16.x` pinned** — never `:latest`.
- Caddy for automatic TLS, systemd units for `api` and `worker`, git-pull deploy.
- **Reconcile 0002 with 0007** — `search_jobs.market_id` and `job_towns` still
  reflect the old market model. Fix before first apply.
- Apply all migrations. Load the **GeoNames US ZIP table** (~41k rows).
- Nightly `pg_dump` → S3, daily DLM snapshot, CloudWatch alarm on disk >80%.

**Gate:** `https://<host>` serves over TLS; `select count(*) from zip_codes`
returns ~41,000; `select * from resolve_place('98022')` returns Enumclaw WA.

---

## Day 2 — Mon 17 Aug · Auth

- `users` table, argon2 password hashing, JWT via `jose`, refresh handling.
- Roles: `admin` and `rep`; reps scoped by `state_codes[]`.
- `SET LOCAL app.user_id` bridge so every RLS policy written for Supabase
  survives unchanged.
- Fastify skeleton, middleware, error envelope, request logging.

**Gate:** two users in different states log in and provably cannot see each
other's rows — tested at the API, not just asserted.

---

## Day 3 — Tue 18 Aug · REST API + live progress

- ~15 endpoints replacing PostgREST: towns, trades, jobs, vendors, outreach,
  settings, usage, export.
- Sort, filter, pagination on the vendor list — it will hold six figures of
  rows, so this has to be right from the start.
- **SSE endpoint** for live job progress, replacing Supabase Realtime.

**Gate:** full CRUD from `curl` against a seeded database, SSE streaming a
fake job.

---

## Day 4 — Wed 19 Aug · Coverage + properties

- `add_coverage`, `estimate_coverage`, `add_state_coverage` wired to the API.
- Paste box parsing: ZIPs, `City, ST`, mixed, hundreds of lines, with
  **per-line resolution errors** returned rather than silent drops.
- Radius control; `allowed_states` derived from the ring.
- Property ingestion: load the 24k homes, roll up to `property_count`, feed
  priority.
- Seed the **20 trades**.

**Gate:** paste `56560`, confirm the preview reads ~13 towns / 260 town-trades,
and that Moorhead comes back `{MN, ND}`. Same for `75501` → `{TX, AR}`. These
two are the regression test for the whole border-state fix.

---

## Day 5 — Thu 20 Aug · Sourcing worker + quota scheduler

- Node worker, systemd, long-running. **No Edge Function contortions.**
- `reserve_query_budget()` — atomic monthly claim. Nothing calls Google without
  going through it.
- Scheduler: highest-priority **never-searched** town-trades, N templates,
  stop at budget. Never re-searches a town-trade.
- Places `searchText` with the CLI field mask; `passes_filter` in the CLI's
  exact order plus the `allowed_states` fix; vendor upsert; crawl queue enqueue.

**Gate:** **golden-file diff** — the worker and `find_vendors.py --no-crawl`
run against the same town and trade and produce the same qualified vendor set.
This is what "ported faithfully" has to mean.

---

## Day 6 — Fri 21 Aug · Crawler

- 11 contact paths in order, first-hit-wins early exit, 1s per-host delay,
  the CLI's User-Agent.
- Extraction: `mailto:` + page text, `EMAIL_NOISE`, length and `@`-count rules,
  rank `100 - 50*own - 10*generic`.
- MX via `dns/promises.resolveMx`, cached in `mx_cache`.
- Concurrency pool across distinct hosts; resume after crash.

**Gate:** golden-file diff #2 — same addresses, same rank order as the CLI.
A job survives `systemctl restart worker` mid-crawl and picks up where it left off.

---

## Day 7 — Mon 24 Aug · Frontend I

- Vite + React + TS + Tailwind, auth flow, protected routes.
- **Coverage screen** — paste, radius, preview-before-commit, priority editor.
- **New Search** — trades, thresholds, target, emails-only, live estimate in
  queries *and* dollars *and* remaining free allowance.
- **Job Progress** — SSE log, running count against target, cancel.

**Gate:** you add a region and start a real job from the browser.

---

## Day 8 — Tue 25 Aug · Frontend II

- **Vendor Table** — sort, filter by trade/town/state/rating/email/status,
  inline edit of status, bid amount, notes.
- **CSV export** — exact column order, `# Reviews`, CLI display strings.
- **Deliverable dashboard** — emails this month against 1,000, queries against
  the free allowance, projected month-end.

**Gate:** export a CSV and import it into your tracker with *Append to current
sheet*. Columns line up or we fix it before Day 9.

---

## Day 9 — Wed 26 Aug · Pilot and measurement

The day that sets the next five years of operating parameters.

- Run all **7 templates** across ~20 town-trades in your densest markets.
- Measure **per-template marginal recall** — how much of the final vendor set
  each phrasing found alone. Decides whether you run 1, 2 or 3 templates.
- Measure **actual qualified-vendors-per-town-trade** against my estimate of 6.
- Retune `templates_per_pass` and confirm the monthly projection clears 1,000.

**Gate:** a measured, written answer to "how many emails per month will this
produce, and what will it cost." Not my estimate — your numbers.

---

## Day 10 — Thu 27 Aug · Hardening and handover

- Rate-limit backoff, budget guard under concurrency, failure paths, monitoring.
- README: local setup, Google Cloud walkthrough, deployment, runbook.
- `.env.example`, restore drill — prove the `pg_dump` actually restores.
- Timed dress rehearsal: you run everything unaided from a clean session.

**Gate:** you operate it without me.

---

## If a day slips

Cut in this order. Each is genuinely optional for "sourcing contractors in
September":

1. **Rep state-scoping (Day 2)** → everyone is admin. Add when reps onboard.
2. **Deliverable dashboard (Day 8)** → the number is one SQL query; run it by hand.
3. **Inline editing (Day 8)** → read-only table + CSV; track outreach in the sheet.
4. **Property ingestion (Day 4)** → prioritise by population instead of home count.

Do **not** cut: the budget reservation, the golden-file diffs, or Day 9. The
first stops a loop bug becoming an invoice, the second is the only evidence the
port is faithful, and the third is the difference between a system that hits
1,000/month and one that hopes to.

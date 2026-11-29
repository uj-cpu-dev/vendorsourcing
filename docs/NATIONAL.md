# National build — architecture, costs, timeline

Supersedes PLAN.md and the Supabase portions of ARCHITECTURE.md.
PORTING.md is unaffected — the CLI logic ports identically either way.

---

## 1. Your senior developer is right, and more right than at county scale

Three of the five constraints in your original brief existed **only** because
Edge Functions are short-lived. On a long-running process they dissolve:

| original constraint | on EC2 |
|---|---|
| 3. Crawling exceeds function timeouts → chained invocations | **Gone.** A worker process runs for hours. Keep the queue for resumability; delete the self-invocation chaining, the `pg_cron` net, and the ~20s budget logic. |
| 4. Use `Deno.resolveDns` | **Risk gone.** Node's `dns/promises.resolveMx` on your own box. The Day-1 spike is no longer needed. |
| 1. Places key must not reach the browser | **Still true, now trivial.** The backend holds it; there was never a path to the browser. |

And one changes character:

**RLS stops being load-bearing.** Under Supabase the browser held a Postgres
connection, so RLS *was* the security boundary. On EC2 the browser talks to
your API and never to Postgres. RLS becomes defence-in-depth — still worth
keeping, roughly an hour of work, catches a whole class of API bug — but a
missing policy is no longer an instant data leak. Worth knowing where your
actual boundary now sits: it's the API's authorisation layer.

At 24,000 homes and ~100,000 vendors to crawl, this isn't a preference.
A national harvest is **3–6 hours of concurrent crawling on one box**. There is
no sane way to do that in 25-second slices.

---

## 2. The one number that sets your budget

Not 24,000. **The number of distinct (city, state) pairs those 24,000 homes
resolve to.**

Contractors are sourced per town, not per home. Forty homes in Richmond need
one Richmond plumber search, not forty. So:

```
Google one-time cost  ≈  distinct_towns × 6 trades × 7 queries × $0.035
```

| distinct towns | town-trades | queries | full | with early-stop |
|---|---|---|---|---|
| 400 | 2,400 | 16,800 | $588 | **$365** |
| 800 | 4,800 | 33,600 | $1,176 | **$729** |
| 1,200 | 7,200 | 50,400 | $1,764 | **$1,094** |
| 1,600 | 9,600 | 67,200 | $2,352 | **$1,458** |
| 2,400 | 14,400 | 100,800 | $3,528 | **$2,187** |
| 4,000 | 24,000 | 168,000 | $5,880 | **$3,646** |

*Early-stop* is a change I'd make for this scale: quit querying a town-trade
once it has produced K qualified vendors with emails, instead of always
running all seven phrasings. Most towns hit the bar on templates 1–3. Saves
roughly 38% and costs you nothing you'd notice.

**Highest-value thing you can do today:** export the city and state columns
of those 24,000 homes and send them to me. `SELECT DISTINCT city, state`
turns every estimate above into an invoice. It's a ten-minute job and it's the
difference between a $365 project and a $2,200 one.

My guess, from how US property portfolios usually cluster: **800–1,600 towns,
so $730–1,460.** But it's a guess until we count.

### What that buys

At 1,600 towns: ~115,000 qualified vendors, **~57,600 published emails**,
covering every market where you hold a home.

Buying those same 57,600 records from a list broker at $0.21–0.30 is
**$12,000–17,000** — and per the research, roughly half bounce.

---

## 3. Architecture

```
Browser ── HTTPS ──> Caddy (TLS, static frontend)
                       │
                       ├── /api/*  ──> Node API (Fastify, JWT auth)
                       │                    │
                       └── /api/jobs/:id/stream (SSE, live progress)
                                            │
                     Worker process (systemd) ──> Google Places API
                       long-running, concurrency pool ──> contractor sites
                                            │              dns.resolveMx
                                            ▼
                                    RDS Postgres 16
```

**One EC2 box, two systemd units** (`api`, `worker`), one RDS instance.
Deploy is `git pull && npm ci && npm run build && systemctl restart`.

### What replaces each Supabase piece

| Supabase | Replacement | Effort |
|---|---|---|
| Postgres | RDS Postgres 16 | none — same SQL, same migrations |
| Auth | `users` table, argon2, JWT via `jose` | ~half a day |
| RLS `auth.uid()` | `SET LOCAL app.user_id` per transaction | ~1 hour, policies unchanged |
| PostgREST auto-API | Hand-written REST — ~15 endpoints | **~1.5 days. The real cost of moving.** |
| Realtime | SSE endpoint off the job tables | ~half day, simpler than websockets |
| Edge Functions | Node worker + API | net *saving* — no timeout gymnastics |
| Secrets | SSM Parameter Store SecureString (free) | ~1 hour |

Net: you add about two days of API and auth plumbing, and remove about a day
and a half of Edge Function workarounds. **Roughly half a day more expensive,
and dramatically better at this scale.**

### Concrete choices

- **Ubuntu 24.04 on t4g.medium** (Graviton, ARM). 2 vCPU / 4 GB is ample —
  crawling is I/O bound, not CPU bound.
- **Node 22 + TypeScript**, Fastify. Not Deno: your team knows Node, and
  `dns/promises` is built in.
- **RDS, not Postgres-on-the-instance.** $12/month buys automated backups and
  point-in-time recovery. This is about to be the system of record for your
  national contractor base; do not run it on an instance store you might
  terminate.
- **Caddy for TLS.** Automatic Let's Encrypt, zero config. Saves the $16/month
  an ALB would cost.
- **Public subnet + security group. No NAT Gateway.** A NAT would add $32/month
  plus $0.045/GB on ~50 GB of crawl traffic, for nothing. This is the most
  common way a small AWS setup quietly doubles in price.

---

## 4. Schema changes for national scale

The current `markets` model — one primary city plus ordered fallback towns,
stop when the target is hit — is a Loudoun-County-shaped abstraction. It does
not survive nationally: "get 20 emails, trying towns in order" would hand you
20 emails from Virginia and nothing anywhere else.

**Add:**

```
properties      id, address, city, state, zip, lat, lng, source,
                status, created_at            -- your 24,000 homes
towns           id, city, state, property_count, first_needed_at
                UNIQUE (city, state)          -- derived from properties
users           id, email, password_hash, role (admin|rep),
                state_codes text[]            -- reps see their states
```

**Change:**

- `search_jobs`: a job now covers a **set** of towns with a **per-town-trade**
  target, not one ordered ring with a global target. Coverage becomes even
  instead of front-loaded.
- `job_towns`: gains its own `target_emails` and counters; ordering is by
  `property_count DESC`, so the towns where you hold the most homes are
  sourced first and a cancelled job still leaves you the most valuable half.
- `markets`: demoted to a saved named grouping of towns. Keep for the UI.
- `organisations`: keep. It's one column and one policy, it costs nothing, and
  multi-entity real estate businesses tend to acquire brands. Reps scope by
  `state_codes`; the org column stays dormant until you need it.

Everything in PORTING.md — filters, extraction, ranking, MX — is untouched.

---

## 5. Complete cost breakdown

### One-time

| item | cost |
|---|---|
| Google Places national harvest (800–1,600 towns, early-stop) | **$730 – $1,460** |
| Build | 8–9 working days |

### Monthly, recurring

| item | cost |
|---|---|
| EC2 t4g.medium | $24.53 |
| RDS db.t4g.micro | $11.68 |
| RDS gp3 storage 20 GB | $2.30 |
| RDS backup storage | $1.00 |
| Route 53 hosted zone | $0.50 |
| S3 (exports, nightly `pg_dump`) | $1.00 |
| CloudWatch basic | $1.00 |
| Data transfer out (crawling is *inbound* — free) | ~$2.00 |
| **Total on-demand** | **$44.01** |
| **With 1-year Compute Savings Plan** | **$33.87** |

Plus Google maintenance re-runs — quarterly refresh of active markets to catch
new businesses, roughly **$50–150/quarter**.

### Correction: your free tier is not what I said it was

I wrote earlier that an account under 12 months old gets 750 EC2 hours and
`db.t4g.micro` free, putting year one near $10/month. **That is wrong for your
account** and I should have checked before saying it.

AWS replaced the 12-month free tier on **15 July 2025**. Accounts created after
that date — yours, at one month old — get a credit-based plan instead:
**$100 on signup, up to $200 after onboarding activities, expiring 6 months
after signup or when the credits run out, whichever comes first.** The old
always-free `t2.micro`/`db.t4g.micro` allowances only apply to accounts opened
before that cutoff.

Practically:

- **$200 of credits covers roughly 6 months** of the Docker-on-EC2 stack below,
  or about 4.5 months of the RDS one.
- **Switch to the Paid plan before the national harvest.** On the Free plan the
  account is restricted when credits run out. Discovering that six hours into
  an overnight crawl is a bad evening.
- AWS credits do **not** apply to Google Places. The harvest is billed by
  Google Cloud and is a separate line entirely.

---

## 5b. Docker Postgres on the instance instead of RDS

**Yes, it cuts the bill by about 26%** — and it's a defensible call here.

| | RDS | Docker on EC2 |
|---|---|---|
| EC2 t4g.medium | $24.53 | $24.53 |
| Postgres | $11.68 | — |
| DB storage | $2.30 (RDS gp3) | $2.40 (EBS gp3 30 GB) |
| Backups | $1.00 | $1.00 (EBS snapshots) |
| Route 53 / S3 / CloudWatch / transfer | $4.50 | $4.50 |
| **Total** | **$44.01** | **$32.43** |

**Saving: $11.58/month, $139/year.**

It's reasonable because your data is *re-derivable*. If the volume is lost you
re-run the harvest — painful and it costs real money, but it isn't gone
forever. That's the property that makes self-hosting the database acceptable
here, and it's why I'd have argued harder if this were transactional data.

### Five guardrails if you do it

1. **Put the database on a separate EBS volume**, not the root volume. Root is
   what gets replaced when the instance is rebuilt. Enable termination
   protection while you're there.
2. **Pin the Postgres image version** — `postgres:16.4`, never `:latest`. A
   surprise major-version bump on `docker compose up` will refuse to start
   against an existing data directory, and it always happens at the worst time.
3. **Nightly `pg_dump` to S3** with a lifecycle rule. This, not the EBS
   snapshot, is your actual backup — it survives a corrupted volume.
4. **Daily EBS snapshot** via Data Lifecycle Manager. The service is free; you
   pay only for snapshot storage.
5. **CloudWatch alarm on disk >80%.** A full disk during a crawl — which is
   writing constantly — is the realistic way this setup loses data.

### The one number that flips the decision

t4g.medium is 4 GB. Postgres plus a Node worker at crawl concurrency 40 lands
around 2.7 GB, which fits. **Push concurrency past ~50 and you'll want
t4g.large**, and at that point:

- Docker + t4g.large = **$56.96**
- RDS + t4g.medium = **$44.01**

Co-locating stops saving money the moment it forces a bigger instance. If your
dev wants to crawl hard, RDS is the cheaper option, not the more expensive one.

---

## 5c. You are optimising the wrong line item

Worth saying plainly, because the Docker question is a good one and it still
isn't where the money is.

**Docker vs RDS saves $139 a year. The harvest costs $1,458 once** — three
years of the entire AWS bill, spent in a single overnight run.

Three decisions on the Google side, at 1,600 towns:

| lever | cost | saves |
|---|---|---|
| baseline: 7 templates, 6 trades | $2,352 | — |
| early-stop per town-trade | $1,458 | **$894** |
| 4 templates instead of 7 | $1,344 | **$1,008** |
| 4 trades instead of 6 | $1,568 | **$784** |

Half an hour spent measuring query-template overlap during the pilot is worth
roughly **seven years** of the Docker saving. That measurement is already on
the plan for the three-state pilot — I'm flagging it so it doesn't get skipped
as a nice-to-have.

Do the Docker thing. It's sound, your dev will be happier operating it, and
$139 is $139. Just don't let it absorb the attention that belongs on the
template count and the trade list.

### Year one, all in

**≈ $1,200 – $2,300** including the national harvest, versus **$12,000–17,000**
to buy the equivalent records — records that carry none of your quality bar
and roughly half of which bounce.

### At volume, talk to Google

Above ~100,000 calls/month, Places moves into volume bands and committed-use
discounts become negotiable. If the town count lands above 2,400, it's worth a
conversation with Google before the harvest, not after.

---

## 6. Revised timeline: 8–9 working days

Five is no longer honest. Here's where it goes.

| day | work |
|---|---|
| **1** | AWS provisioning: VPC/subnet/SG, EC2, RDS, Caddy, TLS, systemd, deploy pipeline. Migrations applied. |
| **2** | Auth: users, argon2, JWT, roles, `SET LOCAL` RLS bridge. Property ingestion: load 24k homes, normalise to `towns`. |
| **3** | REST API: ~15 endpoints, SSE progress stream. |
| **4** | Worker Phase B — Places, filters, state fix, vendor upsert. Golden-file diff vs your CLI. |
| **5** | Worker Phase A — crawl, extract, rank, MX. Concurrency pool, per-host politeness. Golden-file diff #2. |
| **6** | Frontend: New Search, Job Progress, Vendor Table, CSV export. |
| **7** | Markets/Towns screens, rep views scoped by state, admin views. |
| **8** | Hardening: resume-after-crash, budget guard, rate-limit backoff, monitoring. Pilot harvest on 3 states. |
| **9** | Buffer / national harvest run / handover. |

**Want five days?** Cut days 2 and 7: single shared admin login, no rep
scoping, no property ingestion — you paste town lists in by hand. That gets
you sourcing on day 5 and defers the multi-user layer. Given you have agents
in multiple states waiting, I'd rather spend the extra three days than retrofit
auth later.

---

## 7. What you've described that is *not* in this build

> "We get their quotes, the best quote, and then we send to our representative
> in that state."

That's a **quote management workflow**, and it's a second product surface. The
current model has `outreach.bid_amount` — one bid per vendor, globally. What
you're describing needs:

```
quote_requests   property_id, trade_id, status, requested_at
quote_lines      quote_request_id, vendor_id, amount, received_at, notes
assignments      quote_request_id, rep_user_id, sent_at
```

A bid is per *property per trade*, not per vendor. The same plumber quotes
differently on two houses. That distinction is load-bearing and the current
schema can't express it.

**My recommendation: don't build it in this pass.** Sourcing has to work
first — you cannot request quotes from contractors you haven't found. Ship the
national vendor base, run one real quote cycle manually on a handful of homes,
and let that tell you what the workflow actually needs. Building it now means
guessing at a process you haven't run yet.

I'd scope it as a follow-on: roughly a week, once you have real quote cycles
to model against.

---

## 8. What I'd do, in order

1. **Export `SELECT DISTINCT city, state` from the 24,000 homes.** Ten minutes,
   and it converts every number above from an estimate to a budget.
2. **Provision AWS** — VPC, EC2, RDS. Public subnet, no NAT.
3. **Google Cloud**: enable Places API (New), billing, budget alert. Set the
   alert at **1.5× the harvest estimate** once we know the town count, not $25.
4. **Pilot on three states first** — ideally your three densest by home count.
   Roughly $50–100 of Google spend. It validates yield-per-town against my 12
   estimate before you commit to the full harvest. If real yield is 6 rather
   than 12, the national number doubles and you'd want to know that at $80,
   not at $1,400.
5. **Then run the national harvest**, overnight, in one pass.

The pilot in step 4 is the part I'd insist on. Every number in this document
rests on "about 12 qualified vendors per town-trade, about half publishing an
email." The second half is your own measurement from L599. The first half is
mine, and it's the assumption most likely to be wrong.

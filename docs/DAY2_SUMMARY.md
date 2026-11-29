# Day 2 — what we covered, and how Day 3 changes

---

## Covered today

**Auth and the API skeleton, 54 assertions passing** (27 schema + 27
application), verified both here and on your box.

- `withUser()` — transaction-scoped RLS bridge, the only way a route reaches
  the database, with a guard that quarantines a poisoned pooled connection
  rather than serving another tenant's rows
- argon2id passwords, JWT with the algorithm pinned, refresh tokens stored as
  digests and rotated on use, rep scoping by `state_codes[]`
- Error envelope, redacted request logging, environment validated at boot
- `create-admin` with echo-off prompting
- **Migration 011** — the v3 email model: `kind`/`confidence`, five reference
  tables generated directly from your script, suffix domain matching, new job
  options

**Running on the box**: health OK, login working, `/api/auth/me` returning your
real admin identity in "Minimax Properties", and wrong-password and
unknown-account returning byte-identical messages.

**v3 of the CLI reconciled** — `docs/PORTING_V3.md`. The important finding:
pagination defaults to 3 pages, and each page is a separately billed call, so
v3's defaults would cut monthly coverage from ~500 town-trades to ~166. We
default `max_pages` to 1 until the pilot measures whether pages beat templates.

---

## Bugs found — mine, and where they were caught

**Caught by tests, before you saw them (4):** the `vendor_emails` INSERT grant
was never revoked so RLS was the only lock; `SET ROLE` on connect leaked across
a multiplexed backend; `setErrorHandler` registered after routes meant every
error had the wrong shape; port 0 rejected by validation.

**Caught by you, expensively (3):** an `.env` with inline comments (systemd and
bash disagree); a base64 password inside a connection URL; and Caddy running
the stock package config for six days because `systemctl enable --now` does
nothing to an already-running unit.

Every one of the second group is the same shape: **a step that looks done but
silently didn't take effect.** None of them errored. That is now guarded:

- `deploy.sh` — one command, checks preconditions, runs tests, restarts,
  health-checks, verifies the Caddy proxy, and rolls back on failure
- `env.ts` parses connection URLs at boot, so the 500 becomes a startup message
  naming the variable
- `preflight.sh` explicitly detects "Caddy on :80 only" with the fix
- `bootstrap.sh` now restarts Caddy rather than `enable --now`

---

## What I'd change for Day 3

Two things, and the second matters more.

### 1. Stop deploying daily

Days 3–6 are all backend code that I can build and fully test here. There is
nothing to *look at* until the sourcing pipeline works. Deploying each day buys
nothing and costs an hour.

**Deploy at milestones instead:** once when there is a real search to run, and
once when there is a UI to use.

### 2. Reorder — build the pipeline before the plumbing

The original plan puts the REST API on Day 3 and the crawler on Day 6. That
front-loads the part we understand and defers the part we don't.

**The single biggest unknown in this project is whether the pipeline actually
produces good contractors at the rate we estimated.** Everything — the budget,
the 1,000/month target, the template-vs-pages decision, whether 2 templates is
right — rests on numbers I estimated and nobody has measured. That measurement
is currently scheduled for Day 9.

Proposed:

| | original | proposed |
|---|---|---|
| **3** | REST API + SSE | **Coverage wiring + sourcing worker** (Places → filter → vendors), triggered by `npm run sweep` |
| **4** | Coverage + properties | **Crawler + MX + classification** → *first real contractors, first real measurement* |
| **5** | Worker Phase B | REST API + SSE |
| **6** | Crawler | Frontend I |
| **7–8** | Frontend | Frontend II + hardening |
| **9** | Pilot | — |
| **10** | Handover | Handover |

**End of Day 4 you would have real contractors with real verified emails in
your database, and a measured answer to "how many per month, at what cost".**
Five days earlier than planned, and eight days before anyone has to defend the
1,000/month number.

The API and frontend are well-understood work. Crawling a few hundred hostile
contractor websites is not — that is where the surprises live, and it is worth
finding them while there is still time to react.

Nothing is lost: the worker doesn't need the REST API. It reads the queue built
on Day 1 and can be triggered by a script. When the API arrives on Day 5 it
simply becomes another way to start the same job.

It also shortens the plan to **8 days**, because the Day 9 pilot merges into
Day 4.

---

## What I need from you

**Nothing to start Day 3.** The Google key is already on the box, which is all
the worker needs.

**For Day 4's real search**, ideally: your full region list, or just pick one
market to test on — Fargo–Moorhead is already loaded with 520 town-trades
queued and would cost roughly $0 inside the free tier.

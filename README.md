# Vendor Sourcing

Sources and tracks local trade contractors across the United States. Queries
the Google Places API, filters on quality and geography, visits each vendor's
own website looking for a published email address, validates it, and stores
everything in Postgres with outreach tracking and CSV export.

Ported from `find_vendors.py`. The filtering rules, email-extraction ranking
and validation steps came from real failures and are reproduced faithfully —
see **docs/PORTING.md** for the line-by-line mapping and every deliberate
deviation.

---

## Status

**Day 1 of a 10-day build** (Fri 14 Aug → Thu 27 Aug 2026). See
docs/BUILD_SCHEDULE.md.

| | |
|---|---|
| Database schema | done — 10 migrations, 27 passing tests |
| Infrastructure | done — EC2, Docker Postgres, Caddy, systemd, backups |
| Auth | Day 2 |
| REST API + SSE | Day 3 |
| Coverage UI + properties | Day 4 |
| Sourcing worker | Day 5 |
| Crawler + MX | Day 6 |
| Frontend | Days 7–8 |
| Pilot + handover | Days 9–10 |

`dist/api` and `dist/worker` don't exist yet, so
`systemctl start vendorsourcing-api vendorsourcing-worker` will fail until
Day 3. That's expected.

---

## The five constraints, and where each is enforced

These are not conventions. Each is enforced by something that fails loudly.

1. **The Places key never reaches the browser.** It lives only in `.env` on the
   instance, read by the worker process. There is no code path from it to the
   frontend bundle.
2. **Website crawling is server-side.** The worker fetches contractor sites;
   the browser never makes cross-origin requests.
3. **Long-running work is a queue, not a request.** `town_trades` is the
   permanent roadmap; the worker drains it under systemd for hours at a time.
4. **MX validation is server-side**, via Node's `dns/promises.resolveMx`,
   cached per domain in `mx_cache`.
5. **No guessed email addresses, ever.** `vendor_emails.source_url` is
   `NOT NULL`, and the `app` role the API connects as has **no INSERT
   privilege** on that table. Only the worker writes addresses, only with
   provenance. A user can delete a bad address; nobody can invent one.

A sixth, added during the build: **no query reaches Google without
`reserve_query_budget()` granting it first.** That function is the only thing
between a loop bug and an invoice.

---

## Architecture

```
Browser ── HTTPS ──> Caddy (auto TLS, serves the built React app)
                       ├── /api/*                 -> Node API (Fastify, JWT)
                       └── /api/jobs/:id/stream   -> SSE progress
                                                       │
              Worker (systemd, long-running) ──> Google Places API (New)
                concurrency pool             ──> contractor websites
                                             ──> dns.resolveMx
                                                       │
                                            Postgres 16 (Docker, own EBS volume)
```

One t4g.medium instance. Two systemd units. One database container.

**Why not Supabase:** three of the five constraints above existed only because
Edge Functions time out. On a long-running process the invocation chaining,
`pg_cron` heartbeat and 25-second budgeting all disappear, and a national crawl
becomes 3–6 hours on one box. Full reasoning in docs/NATIONAL.md.

**Where the security boundary now sits:** the API's authorisation layer, not
RLS. The browser holds no database connection. RLS is still enabled on every
table as defence in depth — it catches the class of API bug that forgets a
`WHERE org_id` clause — but a missing policy is no longer an instant leak.

---

## Layout

```
db/migrations/     001..010, applied in order by infra/scripts/migrate.sh
db/test/           schema tests — real Postgres, no Docker, no credentials
infra/             bootstrap.sh, docker-compose.yml, Caddyfile, systemd, scripts
docs/              porting notes, cost models, build schedule, runbooks
.env.example       every setting, with the reasoning inline
```

---

## Local development

The schema tests run anywhere Node runs. No Docker, no server, no AWS:

```bash
cd db/test
npm install @electric-sql/pglite
node schema.test.mjs
```

Applies all ten migrations to a real PostgreSQL build and asserts 27
behaviours in about two seconds — including the two border markets
(Moorhead MN → `{MN,ND}`, Texarkana TX → `{TX,AR}`) and the priority-ordering
regression described in docs/DAY1.md.

Run this before any schema change. It is faster than deploying and it has
already caught one bug that would have quietly wasted months of query budget.

---

## Production setup

Full step-by-step with checkpoints: **docs/RUNBOOK_DAY1.md**. Summary:

```bash
# on your machine
aws s3api create-bucket ...            # backups + IAM instance role
aws ec2 create-security-group ...      # 22 from your IPv4 only, 80+443 open
aws ec2 run-instances ...              # t4g.medium, arm64 AMI, 30G root
aws ec2 create-volume ...              # separate 30G gp3, encrypted, for the DB
# point app.yourdomain.com at the Elastic IP BEFORE the next step

# on the instance
sudo bash infra/bootstrap.sh /dev/nvme1n1 app.yourdomain.com
cp .env.example .env && nano .env && chmod 600 .env
docker compose up -d
./infra/scripts/migrate.sh
./infra/scripts/load-zips.sh
```

Two traps worth naming: **no NAT Gateway** (+$32/month for nothing — public
subnet and a security group), and **no ALB** (+$16/month — Caddy does TLS free).

### Gotchas we hit

- `curl ifconfig.me` returns **IPv6** on a dual-stack machine. The instance is
  IPv4-only, so the security-group rule silently never matches. Use `curl -4`,
  and `ssh -4`.
- **Use a subdomain.** Pointing an apex that already serves something at this
  instance takes that site down.
- Ubuntu 24.04 **has no `awscli` package**. `bootstrap.sh` installs CLI v2 from
  AWS directly (aarch64 — t4g is arm64).
- The database volume must **not** be the root volume. Root is replaced when an
  instance is rebuilt.
- Mount Postgres at a **subdirectory** of the EBS volume (`/mnt/pgdata/data`),
  never the volume root. ext4 always creates `lost+found`, so initdb sees a
  non-empty directory and crash-loops with
  *"exists but is not empty ... it contains a lost+found directory"*.
- Generate passwords with `openssl rand -hex 32`, not `-base64`. Base64 output
  contains `+`, `/` and `=`, which are invalid unencoded in `DATABASE_URL` and
  fail much later as an authentication error.
- **Never paste `.env` anywhere.** If a key reaches a chat, an issue tracker or
  a screenshot, rotate it — the Places key has no application restrictions by
  design, so possession is use.
- **Quote any `.env` value containing `(`, `)`, `;` or spaces** — notably
  `USER_AGENT`. Bash aborts sourcing at the syntax error and every variable
  *below* that line is silently unset. Compose uses its own parser and works
  regardless, so the breakage appears only in the shell scripts. Verify with
  `set -a; . ./.env; set +a && echo $BACKUP_S3_BUCKET`.
- A 25-mile radius pulls in more towns than you'd guess — 26 around
  Fargo-Moorhead, most of them hamlets. At 20 trades and 2 templates that is
  1,040 queries, i.e. **one market ≈ one month of free budget**. Load
  population and set a floor before sweeping; see docs/DAY1.md.

---

## Google Cloud configuration

Get this exactly right or every search returns 403.

1. **Enable the right API.** Library → **"Places API (New)"**. The service name
   must read `places.googleapis.com`. The legacy **"Places API"** is a
   different product and will not work.
2. **Link billing.** Verification can take hours; start it first.
3. **Create an API key.** Credentials → Create credentials → API key.
4. **API restrictions → tick "Places API (New)".** The list shows "Places API"
   and "Places API (New)" as separate entries. The (New) entry only appears
   once the API is enabled in step 1.
5. **Application restrictions → None.** This is a server-to-server call from
   the instance; an HTTP-referrer restriction rejects it.
6. **Budget alert.** Billing → Budgets. $25 is a sane first ceiling.

Put the key in `.env` as `GOOGLE_PLACES_API_KEY`. Nowhere else, ever.

Verify before you need it — one call, about 3.5 cents:

```bash
curl -s -X POST 'https://places.googleapis.com/v1/places:searchText' \
  -H 'Content-Type: application/json' \
  -H "X-Goog-Api-Key: $GOOGLE_PLACES_API_KEY" \
  -H 'X-Goog-FieldMask: places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.websiteUri,places.rating,places.userRatingCount,places.businessStatus' \
  -d '{"textQuery":"plumber in Moorhead, MN","pageSize":5}'
```

`blocked` or `restricted` in the error means step 4 is wrong.

---

## Adding coverage

A region is whatever you type. Paste a ZIP or `City, ST`; the radius pulls in
the surrounding towns.

```sql
select * from estimate_coverage('<org>', '98022');   -- preview + cost first
select add_coverage('<org>', '98022', 25);           -- commit
select add_state_coverage('<org>', 'TX');            -- a whole state
-- the entire country:
select add_state_coverage('<org>', s)
  from (select distinct state_code from zip_codes) x(s);
```

`towns.allowed_states` is derived from the states actually inside the radius,
so border markets keep their cross-state contractors automatically — Moorhead
picks up Fargo ND, Texarkana picks up the Arkansas side. There is no list of
border towns to maintain.

Priority is `property_count` first, population second. **Any town where you
hold a home outranks every town where you don't** — the queue only ever drains
from the top, so this decides what your budget actually buys.

---

## Operating it

**The budget model.** Google gives 1,000 Text Search Enterprise calls free per
month, resetting on the 1st. At `TEMPLATES_PER_PASS=2` that is ~500 town-trades
a month, which yields roughly 1,275 verified emails — so **Google costs $0**.
Full working in docs/DELIVERABLE.md.

Raising `MONTHLY_QUERY_BUDGET` above 1000 means paying ~$0.035 per extra query.
A 250-query buffer costs $8.75/month and is cheap insurance against a thin
month.

**Monthly cost:** ~$32.43 AWS, $0 Google. See docs/NATIONAL.md.

**Backups.** `infra/scripts/backup.sh` runs nightly at 03:15 via cron: custom-
format `pg_dump` to S3, 30-day retention, refuses to upload anything under
100 KB. Daily EBS snapshots via Data Lifecycle Manager are a second line, not
the first — a snapshot faithfully preserves a corrupted volume, a dump does
not.

Restore:

```bash
aws s3 cp s3://$BACKUP_S3_BUCKET/db/<file>.dump /tmp/
docker compose exec -T db pg_restore -U $POSTGRES_USER -d vendorsourcing \
  --clean --if-exists < /tmp/<file>.dump
```

**Monitoring.** `check-disk.sh` runs every 10 minutes and alarms above 80%. A
full disk during a crawl — which writes constantly — is the realistic way this
setup loses data.

**Logs.** `journalctl -u vendorsourcing-worker -f`, `-u vendorsourcing-api -f`,
Caddy at `/var/log/caddy/access.log`.

---

## CSV export

Column order is fixed to match the existing tracker, so *Append to current
sheet* lines up:

```
Company Name, Contact Name, Phone, Email, Source, Google Rating,
# Reviews, Service Area, Date Emailed, Status, Bid Amount, Notes
```

`# Reviews` keeps the CLI's header, not the shorter `Reviews` — see
docs/PORTING.md D1. `Status` exports the CLI's display strings
(`Not contacted`) while the database stores the enum (`not_contacted`).

`Contact Name` is always blank: the pipeline finds companies, not people. The
highest-value future addition is enriching the vendors you actually work with
with an owner's name — see docs/COSTS.md §5.

---

## Out of scope

Sending email, templates, reply tracking, licence or insurance verification,
scheduling, invoicing. Sourcing and tracking only.

Quote management — bids per property per trade, routed to the state rep — is a
genuine second product surface and deliberately deferred. The current schema
holds one bid per vendor, which cannot express "the same plumber quoted
differently on two houses". See docs/NATIONAL.md §7.

---

## Attribution

US postal code data from [GeoNames](https://www.geonames.org/), licensed
**CC BY 4.0**. Attribution is required if any interface derived from this data
is published externally.

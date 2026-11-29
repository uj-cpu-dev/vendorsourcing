# Day 4 — deploy and run the first real search

The milestone deploy. ~20 minutes, and at the end you'll have real contractors
with verified email addresses in your database, plus the measurements the whole
cost model rests on.

**Google spend for everything below: about $0.70.** Inside the free tier, so
most likely $0.00.

---

## 1 · Ship it

```bash
# laptop
cd ~/Downloads && rm -rf vendorsourcing
unzip -q vendorsourcing.zip -d vendorsourcing && cd vendorsourcing

export HOST=app.minimaxproperties.com
rsync -av --delete --exclude '.env' --exclude 'node_modules' --exclude 'dist' \
  -e "ssh -4 -i ~/.ssh/vendorsourcing.pem" \
  db infra docs src test README.md docker-compose.yml \
  package.json package-lock.json tsconfig.json .env.example \
  ubuntu@$HOST:/opt/vendorsourcing/

ssh -4 -i ~/.ssh/vendorsourcing.pem ubuntu@$HOST
```

```bash
# on the box — one command now
cd /opt/vendorsourcing
chmod +x infra/scripts/*.sh
./infra/scripts/deploy.sh
```

`deploy.sh` checks `.env` parses and the passwords are URL-safe, runs `npm ci`,
builds, applies migration 012, runs all 102 tests, restarts the API,
health-checks it, verifies Caddy proxies `/api`, and **rolls back to the
previous build if anything fails**.

If it exits 0 you're deployed. If not, it says why and nothing changed.

---

## 2 · Verify the key before spending anything

```bash
./infra/scripts/preflight.sh --google
```

`--google` spends exactly one Places call (~3.5¢) to prove the key works. Worth
it: a misconfigured key discovered here costs one call, discovered during the
pilot it costs the whole run's setup time.

Expect green across environment, storage, database, budget, web and backups.
`population data present` will WARN — that's the SimpleMaps load, still
outstanding, and it doesn't block anything today.

---

## 3 · Plan the pilot before running it

```bash
npm run sweep -- --dry-run --limit 8
```

Prints pending queue depth, budget used and remaining, queries per town-trade,
and how many town-trades that affords. **No Google calls, no budget spent.**

You have 20 town-trades queued from Day 1 (Moorhead + Fargo ring, 20 trades).
At 2 templates × 1 page that's 2 queries each.

---

## 4 · The pilot — 8 town-trades, ~16 queries

```bash
npm run sweep -- --limit 8
```

Live output per town-trade, then a summary: vendors saved, the **rejection
breakdown**, and measured yield against the planning estimate of 6 per
town-trade.

**Watch for:** if `vendor: lead-gen directory` dominates, the blocklist is
doing its job. If `vendor: rating` dominates, 4.3 stars is too strict for
Fargo–Moorhead and worth lowering. If `out of state` appears at all, tell me —
`allowed_states` should be `{MN,ND}` and that would mean it isn't working.

---

## 5 · Crawl — free, just slow

```bash
npm run crawl -- --limit 40
```

No Google cost. Expect roughly 11 pages per site: most contractors publish only
`info@`, and v3 keeps looking for a named address until the path list runs out.

Output gives you the **publish rate** — what fraction of crawled vendors
actually publish an address — against the planning estimate of 50%. That number
and the yield from step 4 are what the 1,000/month target rests on.

---

## 6 · Look at what you got

```bash
set -a; . ./.env; set +a
docker compose exec -T db psql -U "$POSTGRES_USER" -d vendorsourcing <<'SQL'
select name, city, state, rating, reviews, best_email, best_email_rank as rank,
       outreach_status
  from vendors_deduped
 where best_email is not null
 order by best_email_rank desc, reviews desc
 limit 25;

select confidence, kind, count(*) from vendor_emails group by 1,2 order by 1,2;

select tt.status, count(*), sum(tt.qualified_found) as qualified,
       sum(tt.queries_spent) as queries
  from town_trades tt group by 1;

select queries_used, 1000 - queries_used as remaining from api_usage
 where year_month = to_char(now(),'YYYY-MM');
SQL
```

**That first query is the product.** Real contractors, real addresses, ranked,
every one of them published on the company's own website.

---

## 7 · The measurement — templates vs pages

The decision that sets your operating parameters for years. Two arms, ~$0.60
total:

```bash
# Arm A — more templates, one page
npm run sweep -- --limit 4 --templates 7 --pages 1     # 28 queries

# Arm B — fewer templates, three pages
npm run sweep -- --limit 4 --templates 2 --pages 3     # 24 queries
```

Then:

```bash
docker compose exec -T db psql -U "$POSTGRES_USER" -d vendorsourcing <<'SQL'
select j.templates, j.max_pages, j.queries_spent,
       (j.counts->>'vendors_saved')::int as vendors,
       round((j.counts->>'vendors_saved')::numeric
             / nullif(j.queries_spent,0), 2) as vendors_per_query
  from search_jobs j
 where j.status = 'complete'
 order by j.created_at desc limit 6;
SQL
```

**`vendors_per_query` is the answer.** Whichever arm is higher is how you run
from now on. If pagination wins, set `MAX_PAGES=3`; if templates win, raise
`TEMPLATES_PER_PASS`. One line in `.env` either way.

Send me the table and I'll work through what it means for the 1,000/month
number.

---

## If something looks wrong

```bash
sudo journalctl -u vendorsourcing-api -n 40 --no-pager
./infra/scripts/preflight.sh
docker compose exec -T db psql -U "$POSTGRES_USER" -d vendorsourcing \
  -c "select status, error, rejections from search_jobs order by created_at desc limit 3;"
```

A sweep that stops early is usually the budget, and it says so. A 403 from
Google stores the decoded reason in `search_jobs.error` — it names the exact
checkbox.

**Nothing here is destructive.** Every sweep is capped by the reservation, the
crawler never re-fetches a completed row, and the worst case is spending part
of a free monthly allowance that resets on the 1st.

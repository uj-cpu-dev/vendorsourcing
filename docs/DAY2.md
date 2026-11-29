# Day 2 — Auth + API skeleton · complete

**54 assertions passing** — 27 schema, 27 application — all run here before you
see them. Unlike Friday, nothing in this ships untested.

---

## The gate

> Two users in different states provably cannot see each other's rows, tested
> at the API rather than asserted.

Passing, and tested through the **production code path**: real `node-postgres`,
real connection pool, real transactions, real RLS. The harness runs PostgreSQL
over the wire protocol (PGlite + socket server), so there are no mocks and no
adapters between the tests and the code that will run on your box.

```
ok - organisation isolation          (4)
ok - rep state scoping               (4)
ok - no guessed addresses            (2)
ok - sessions                        (1)
ok - login                           (5)
ok - tokens                          (6)
ok - password change                 (1)
ok - pooled-connection leak guard    (4)
27 passed, 0 failed
```

---

## What was built

**`withUser()`** — the only way a route touches the database. Opens a
transaction, sets `app.user_id` **transaction-locally**, runs your query, and
discards the setting on commit *or* rollback. Every row a route sees is
filtered by Postgres, not by the route remembering to add a `where` clause.

**Auth** — argon2id at OWASP minimums (Rust bindings, prebuilt, no node-gyp on
deploy), JWT via `jose` with the algorithm pinned, refresh tokens stored only
as SHA-256 digests so a database leak cannot mint sessions, and rotation on
every refresh so a stolen token works at most once.

**Rep scoping** — `state_codes[]` on the user, enforced in the RLS policy.
Widening a rep's scope takes effect on their next query, no re-login.

**Error envelope, request logging with secrets redacted, env validation that
fails at boot** rather than at 3am.

---

## Four bugs the tests caught

**1. The no-guessed-addresses rule was one lock, not two.** The test asserted
`permission denied` and got `violates row-level security policy`. Migration 009
had granted INSERT on *every* table to `app`, so the only thing stopping a user
hand-adding an email address was the *absence* of an RLS policy. Anyone later
adding an INSERT policy — or running `DISABLE ROW LEVEL SECURITY` while
debugging — would have opened it silently. 011 now revokes the grant as well.
Two independent locks, which is what that rule deserves.

**2. `SET ROLE` on connect leaked across connections.** I originally dropped
app-pool connections into the `app` role at connect time. On a multiplexed
backend that leaked into *other* connections entirely — the owner pool started
running as `app`, silently returning zero rows for the worker. Now it is
`SET LOCAL ROLE` inside the transaction, same reasoning as `app.user_id`: if it
isn't transaction-scoped, it's a leak waiting for the right interleaving.

**3. Every error response had the wrong shape.** `setErrorHandler` was
registered *after* `app.register(authRoutes)`. `register()` creates a child
encapsulation context, and a child created before the handler exists inherits
Fastify's default serialiser. Every route returned
`{statusCode, code, error, message}` instead of `{error: {code, message}}` —
the API would have shipped with a documented contract it didn't honour. Error
handlers now go in before any route.

**4. Port 0 was rejected by env validation.** Trivial, but the validator did
exactly its job: refused to start and said why.

---

## Deliberate decisions

- **Login is not an account-enumeration oracle.** Unknown email and wrong
  password return identical messages, and an unknown email still runs a dummy
  argon2 verify so the timings are comparable. Tested.
- **The JWT claims are not the security boundary.** `role` and `states` in the
  token are for routing and UI. Row scoping comes from `app.user_id` in
  Postgres, so a tampered `states` claim changes nothing about which rows come
  back. Both layers must agree before data moves.
- **`PLACEHOLDER` cannot be used to log in.** The Day 1 seed row is inert until
  you set a real password. Tested.
- **Changing a password revokes every session.** Not optional.

## One thing the tests deliberately do not assert

The leak guard destroys a poisoned connection rather than returning it to the
pool. In real PostgreSQL each connection is its own backend process, so that
genuinely discards its settings — but PGlite multiplexes every connection onto
one backend, so the test database cannot model it. The two tests either side
prove the transaction-scoped path never leaks in the first place; the
quarantine is belt-and-braces on top. Noted in `test/leak.test.mjs` rather than
quietly skipped.

---

## Deploy this

```bash
cd /opt/vendorsourcing
git pull   # or re-copy from the archive
npm ci
npm run build
./infra/scripts/migrate.sh          # applies 011
npm run test                        # 27 assertions, no infra needed
node dist/scripts/create-admin.js you@minimaxproperties.com
sudo systemctl start vendorsourcing-api
curl -s localhost:8080/api/health
```

`create-admin` prompts for the password with echo off — it is never an
argument, so it cannot reach your shell history or the process list. It also
revokes existing sessions for that user.

Health check should return `{"status":"ok","db":true,"version":"day2"}`.

The worker unit will still fail to start — that is Days 5–6.

---

## Also landed: migration 011 (v3 model)

From `docs/PORTING_V3.md`, so Days 5–6 aren't a rewrite:

- `vendor_emails.kind` and `.confidence`; `rank_score` becomes derived via
  `email_rank()`
- Five new reference tables — noise, disposable, free, undeliverable, role —
  seeded **generated directly from the v3 script**, not transcribed
- `domain_matches()` for suffix blocklist matching (`pro.angi.com` now caught)
- Job options: `max_pages`, `strict_named`, `allow_free`, `smtp_verify`,
  `rejections` jsonb

`max_pages` defaults to **1**, not v3's 3. Each page is a separately billed
call, so 3 cuts monthly coverage from ~500 town-trades to ~166. One number to
change once the Day 9 pilot has measured it.

`bark.com` stays on the blocklist. v3 dropped it; I've kept it as the
conservative default since you didn't call it either way — say the word and
it's one row to delete.

---

## Day 3

REST API proper: towns, trades, jobs, vendors, outreach, settings, usage,
export — plus the SSE progress stream. All testable here the same way.

Nothing needed from you unless you want a different admin email.

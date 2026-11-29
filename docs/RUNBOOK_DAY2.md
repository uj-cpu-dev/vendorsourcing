# Day 2 deploy — step by step

~10 minutes. Yes, you SSH into the instance, but steps 1–2 run on your laptop.

Verified clean-room here: unzip → `npm ci` → `tsc` → 27/27 tests pass. The same
sequence runs below.

---

## 1 · On your laptop — get the package

Save `vendorsourcing.zip` from the chat, then:

```bash
cd ~/Downloads
rm -rf vendorsourcing && unzip -q vendorsourcing.zip -d vendorsourcing
cd vendorsourcing
ls                       # db infra docs src test package.json ...
```

## 2 · Copy it up

**`--exclude` matters: it protects your `.env` and the Postgres data.**

Two corrections learned the hard way:

- **`web` must be in the list.** This runbook predated the frontend, and
  omitting it shipped API changes against a stale UI — which looks like the
  deploy silently did nothing.
- **Do not list a file you do not have.** rsync exits 23 on a missing source,
  and a non-zero rsync prints `IO error encountered -- skipping file deletion`
  and turns `--delete` OFF. A failing rsync therefore leaves stale files on the
  server forever. If the last line is not `sent N bytes`, do not deploy.

```bash
export HOST=app.minimaxproperties.com
rsync -av --delete \
  --exclude '.env' --exclude 'node_modules' --exclude 'dist' \
  --exclude 'tsconfig.tsbuildinfo' \
  -e "ssh -4 -i ~/.ssh/vendorsourcing.pem" \
  db infra docs src test web README.md docker-compose.yml \
  package.json package-lock.json tsconfig.json \
  ubuntu@$HOST:/opt/vendorsourcing/
```

## 3 · SSH in

```bash
ssh -4 -i ~/.ssh/vendorsourcing.pem ubuntu@app.minimaxproperties.com
cd /opt/vendorsourcing
```

## 4 · Install and build

```bash
npm ci --no-audit --no-fund      # reproducible: uses package-lock.json
npm run build                    # -> dist/api, dist/lib, dist/scripts
ls dist/api/index.js dist/scripts/create-admin.js
```

First `npm ci` pulls the argon2 native binary for arm64 — a few seconds, no
compiler needed.

## 5 · Apply migration 011

```bash
./infra/scripts/migrate.sh
```

Expect `applying 011_v3_model.sql` then `applied | 11`.

## 6 · Make sure the `app` role has the right password

Day 1 may have skipped this. It is idempotent, so run it either way — use the
exact password inside `APP_DATABASE_URL`:

```bash
set -a; . ./.env; set +a
grep -o 'app:[^@]*' <<< "$APP_DATABASE_URL"     # shows the password in the URL

docker compose exec -T db psql -U "$POSTGRES_USER" -d vendorsourcing \
  -c "alter role app with password '<that exact value>';"
```

## 7 · Run the tests on the box

```bash
npm test
```

27 passing, ~30 seconds. Needs no database of its own — it starts a temporary
PostgreSQL in-process. If these pass here, the code matches the schema on this
machine.

## 8 · Create your login

```bash
node dist/scripts/create-admin.js uj.dev0913@gmail.com
```

Prompts twice with echo off. Minimum 12 characters. Replaces the `PLACEHOLDER`
seeded on Day 1 and revokes any existing sessions.

## 9 · Start the API

```bash
sudo systemctl start vendorsourcing-api
sudo systemctl enable vendorsourcing-api
sudo systemctl status vendorsourcing-api --no-pager | head -12
```

**If it fails to start**, the env validator will name the exact variable:

```bash
sudo journalctl -u vendorsourcing-api -n 40 --no-pager
```

Most likely cause is `.env` formatting — systemd only treats `#` as a comment
at the *start* of a line, so an inline comment becomes part of the value.
`.env.example` in this package has them all moved onto their own lines; compare
yours against it.

---

## 10 · Verify

**On the box:**

```bash
curl -s localhost:8080/api/health
```

→ `{"status":"ok","db":true,"version":"day2"}`

**Log in and use the token:**

```bash
TOKEN=$(curl -s -X POST localhost:8080/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"uj.dev0913@gmail.com","password":"<your password>"}' \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])')

curl -s localhost:8080/api/auth/me -H "Authorization: Bearer $TOKEN"
```

→ your id, email, role `admin`, org name.

**Prove the failure paths:**

```bash
# wrong password and unknown account must be indistinguishable
curl -s -X POST localhost:8080/api/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"uj.dev0913@gmail.com","password":"wrong"}'
curl -s -X POST localhost:8080/api/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"nobody@nowhere.test","password":"wrong"}'
# no token at all
curl -s localhost:8080/api/auth/me
```

All three → `{"error":{"code":"unauthorized","message":"..."}}`, and the first
two must have **identical** messages.

**From your laptop, through Caddy:**

```bash
curl -s https://app.minimaxproperties.com/api/health
```

Same JSON. Do **not** run this from the instance — AWS does not hairpin, so
connecting to your own Elastic IP times out even when everything is fine.

---

## 11 · Preflight

```bash
./infra/scripts/preflight.sh
```

One command, full picture: env parses, volume, database, migrations, ZIP
count, budget, Caddy, backups.

---

## Expected non-failures

- **`vendorsourcing-worker` will not start.** It points at `dist/worker`, which
  is Days 5–6. Leave it stopped.
- **`https://app.minimaxproperties.com` returns 404 in a browser.** Correct —
  `/srv/app` is empty until the frontend lands on Day 7. Only `/api/*` responds.

## If you need to roll back

Nothing here is destructive. The API is a separate process; stopping it leaves
the database untouched:

```bash
sudo systemctl stop vendorsourcing-api
```

Migration 011 only adds columns, tables and a `revoke`. If you ever need to
undo the revoke specifically:

```sql
grant insert, update on vendor_emails to app;   -- re-opens the guessed-address hole
```

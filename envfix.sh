#!/usr/bin/env bash
# envfix.sh — the real root cause: NaN crawl settings. Diagnose, fix, retry.
#
#   ./envfix.sh            show what the app sees; change nothing
#   ./envfix.sh --fix      repair the broken lines, reset the burned rows,
#                          restart the services
#
# Run from ~/vendorsourcing.
#
# THE CHAIN
#
#   crawlDefaults() does  Number(process.env['CRAWL_TIMEOUT_MS'] ?? 15000)
#
# `?? ` substitutes the default only when the variable is ABSENT. A variable
# that is PRESENT but not numeric gives NaN. Then inside harvest():
#
#   const timeout = opts.timeoutMs ?? 15_000
#
# which does not catch NaN either, so NaN reaches the fetch, every request
# aborts instantly, harvest swallows the error and returns an empty result.
# 1,000 sites, 0 found, 0 failed, finished in milliseconds.
#
# The suspected culprit is an inline comment:
#
#   CRAWL_CONCURRENCY=20          # >50 needs t4g.large; RDS is cheaper
#
# If that comment is not stripped, the value is "20          # >50 needs…"
# and Number() of it is NaN. My preflight already reported limit and
# concurrency as NaN, which fits exactly.
#
# This affects the GOOGLE crawler too — same crawlDefaults, same timeout.
#
# Without --fix nothing is written, nothing is restarted.

set -uo pipefail

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem
FIX=no
[ "${1:-}" = "--fix" ] && FIX=yes

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · what the application actually sees"
ssh -4 -i "$KEY" "$BOX" bash -s -- "$FIX" <<'REMOTE'
set -uo pipefail
FIX="$1"
cd /opt/vendorsourcing || exit 1

echo "  the raw lines in .env:"
grep -nE '^(CRAWL_|MAX_CRAWL)' .env | sed 's/^/    /' || echo "    (none)"

echo
echo "  as the app parses them:"
# Through the app's own dotenv, so this is what crawlDefaults() really gets —
# not what the file looks like to a human.
node -e '
const path = "/opt/vendorsourcing/.env";
let parsed;
try {
  parsed = require("dotenv").parse(require("fs").readFileSync(path));
} catch (e) {
  console.log("    could not load dotenv: " + e.message);
  process.exit(0);
}
const keys = ["CRAWL_CONCURRENCY","CRAWL_HOST_DELAY_MS","CRAWL_TIMEOUT_MS","MAX_CRAWL_PER_JOB"];
let bad = 0;
for (const k of keys) {
  const raw = parsed[k];
  if (raw === undefined) {
    console.log(`    ${k.padEnd(22)} unset        -> default used, fine`);
    continue;
  }
  const n = Number(raw);
  const ok = Number.isFinite(n) && n > 0;
  if (!ok) bad++;
  console.log(`    ${k.padEnd(22)} ${JSON.stringify(raw).slice(0,42).padEnd(44)} -> ${ok ? n : "NaN  ** BROKEN **"}`);
}
require("fs").writeFileSync("/tmp/vs-env-bad", String(bad));
' 2>&1 | sed 's/^//'

BAD=$(cat /tmp/vs-env-bad 2>/dev/null || echo "?")
echo
echo "  broken settings: $BAD"

if [ "${BAD:-0}" = "0" ]; then
  echo
  echo "  Nothing wrong in .env — so the NaN comes from somewhere else."
  echo "  Stop here and paste this output."
  exit 0
fi

if [ "$FIX" != "yes" ]; then
  echo
  echo "  Re-run with --fix to repair these, reset the burned rows and restart."
  exit 0
fi

echo
echo "  --- repairing .env ---"
sudo cp -n .env .env.bak-envfix 2>/dev/null || true
sudo python3 - <<'PY'
import re
p = '/opt/vendorsourcing/.env'
src = open(p).read().split('\n')
out, fixed = [], []

# Only touch the crawl settings, and only when the value is followed by an
# inline comment. The comment is kept — moved to its own line above — because
# it says something worth keeping about instance sizing.
pat = re.compile(r'^((?:CRAWL_|MAX_CRAWL)[A-Z_]*)=([^#\n]*?)\s+(#.*)$')
for line in src:
    m = pat.match(line)
    if m:
        key, val, comment = m.group(1), m.group(2).strip(), m.group(3)
        out.append(comment)
        out.append(f'{key}={val}')
        fixed.append(f'{key}={val}   (was trailing "{comment[:40]}")')
    else:
        out.append(line)

if fixed:
    open(p, 'w').write('\n'.join(out))
    for f in fixed:
        print('    ' + f)
else:
    print('    no inline comments on crawl settings — left alone')
PY

echo
echo "  --- re-reading ---"
node -e '
const parsed = require("dotenv").parse(require("fs").readFileSync("/opt/vendorsourcing/.env"));
for (const k of ["CRAWL_CONCURRENCY","CRAWL_HOST_DELAY_MS","CRAWL_TIMEOUT_MS","MAX_CRAWL_PER_JOB"]) {
  const raw = parsed[k];
  if (raw === undefined) { console.log(`    ${k.padEnd(22)} unset`); continue; }
  const n = Number(raw);
  console.log(`    ${k.padEnd(22)} ${JSON.stringify(raw).padEnd(14)} -> ${Number.isFinite(n)&&n>0 ? n : "STILL BROKEN"}`);
}'

echo
echo "  --- putting the burned rows back ---"
# Marked done, no address, no error: never actually visited, because the
# fetch aborted before it started. They would otherwise never be retried.
URL=$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2- | tr -d '"'"'"'')
docker exec -i vendorsourcing-db psql "$URL" -At -c "
  update osm_queue
     set status = 'waiting', crawled_at = null, claimed_at = null,
         error = null, attempts = 0
   where status = 'done' and found_email is null and error is null;" \
  2>&1 | sed 's/^/    /'
docker exec -i vendorsourcing-db psql "$URL" -At -F' | ' -c "
  select status, count(*)::text from osm_queue group by status order by 2 desc;" \
  2>&1 | sed 's/^/    /'

echo
echo "  --- restarting so the new values are read ---"
# .env is read at startup, so nothing changes until the processes restart.
sudo systemctl restart vendorsourcing-worker vendorsourcing-api
sleep 4
for s in vendorsourcing-worker vendorsourcing-api; do
  printf '    %-28s %s\n' "$s" "$(systemctl is-active $s)"
done
REMOTE

if [ "$FIX" != yes ]; then
  cat <<'EOF'

── nothing changed ──
  If the table above shows "** BROKEN **", run:

    ./envfix.sh --fix

  which moves those inline comments onto their own line, puts the rows that
  were marked read-but-never-fetched back to waiting, and restarts.
EOF
  exit 0
fi

cat <<'EOF'

── done ──
  Press Run with 100 and watch:

    bash /tmp/vs-watch.sh

  What should be different: the batch takes minutes rather than milliseconds,
  some sites fail, and some produce an address. If it is still instant and
  still zero, the NaN is coming from somewhere other than .env and the next
  thing to read is harvest() itself.
EOF

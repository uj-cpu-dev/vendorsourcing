#!/usr/bin/env bash
# restart-crawl.sh — finish what envfix.sh started.
#
#   ./restart-crawl.sh
#
# Run from ~/vendorsourcing.
#
# envfix.sh repaired .env and reset the 1,100 rows, then silently stopped.
# The reason is a bug in that script:
#
#     docker exec -i vendorsourcing-db psql ...
#
# -i attaches the container's stdin, and stdin was the heredoc feeding the
# script to bash. docker exec consumed the rest of my own script. Every
# docker exec below redirects from /dev/null so it cannot happen again.
#
# So the settings are fixed on disk but both services are still running with
# the NaN values they read at startup. This restarts them and shows what they
# picked up.
#
# Read-only apart from the restart.

set -uo pipefail

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · the settings as they now stand"
ssh -4 -i "$KEY" "$BOX" bash -s <<'REMOTE'
set -uo pipefail
cd /opt/vendorsourcing || exit 1

grep -nE '^(CRAWL_|MAX_CRAWL)' .env | sed 's/^/    /'

echo
echo "  how they reach the process:"
# If systemd loads these with EnvironmentFile, that is the whole story: it
# treats # as a comment only at the START of a line, so a trailing comment
# became part of the value.
for s in vendorsourcing-worker vendorsourcing-api; do
  f=$(systemctl cat "$s" 2>/dev/null | grep -i 'EnvironmentFile' | head -1)
  printf '    %-28s %s\n' "$s" "${f:-(no EnvironmentFile — loaded by the app itself)}"
done

echo
echo "  sanity check on the repaired values:"
awk -F= '/^(CRAWL_|MAX_CRAWL)/ {
  v = $2
  gsub(/^[ \t]+|[ \t]+$/, "", v)
  ok = (v ~ /^[0-9]+$/) ? "ok" : "STILL NOT A NUMBER"
  printf "    %-24s %-12s %s\n", $1, v, ok
}' .env

echo
echo "  queue:"
docker exec -i vendorsourcing-db psql \
  "$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2- | tr -d '"'"'"'')" \
  -At -F' | ' -c "select status, count(*)::text from osm_queue group by status order by 2 desc" \
  </dev/null 2>&1 | sed 's/^/    /'

echo
echo "  --- restarting ---"
sudo systemctl restart vendorsourcing-worker vendorsourcing-api
sleep 5
for s in vendorsourcing-worker vendorsourcing-api; do
  printf '    %-28s %s  (up since %s)\n' "$s" \
    "$(systemctl is-active $s)" \
    "$(systemctl show -p ActiveEnterTimestamp --value $s | cut -d' ' -f2-3)"
done

echo
echo "  --- what the worker says on waking ---"
sleep 6
sudo journalctl -u vendorsourcing-worker --since '-30 seconds' --no-pager -o cat \
  2>/dev/null | tail -12 | sed 's/^/    /'
REMOTE

cat <<'EOF'

── next ──
  Press Run with 100, then watch:

    bash /tmp/vs-watch.sh

  Three things say it is genuinely fetching now:

    · the batch takes MINUTES, not milliseconds
    · some sites fail — dead domains, timeouts, bad certificates
    · the preflight no longer warns about limit or concurrency

  If it is still instant and still zero, .env was not the only source of the
  NaN and harvest() is next.
EOF

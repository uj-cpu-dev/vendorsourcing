#!/usr/bin/env bash
# stuck.sh — why did the worker crash nine times, and free the stranded rows.
#
#   ./stuck.sh           diagnose only
#   ./stuck.sh --fix     also put the stranded rows back
#
# Run from ~/vendorsourcing.
#
# TWO SYMPTOMS
#
# 1. The UI says 266 READING, the worker says idle. Those rows sit in
#    'crawling' — claimed by a process that then died. pendingOsmOrgs only
#    looks for 'ready', so nothing will ever claim them again. The code hands
#    rows back when a BATCH fails; it cannot when the PROCESS dies.
#
# 2. restarts=9, against 0 at 14:05. systemd's NRestarts counts restarts its
#    own Restart= policy triggered — not the ones our deploys did — so the
#    worker has crashed nine times while crawling.
#
# The reclaim below respects `attempts`: a row that has already been claimed
# three times is marked failed rather than released again, because if one
# site is what kills the worker, putting it back starts the loop over.
#
# Without --fix nothing is written.

set -uo pipefail

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem
FIX=no
[ "${1:-}" = "--fix" ] && FIX=yes

ssh -4 -i "$KEY" "$BOX" bash -s -- "$FIX" <<'REMOTE'
set -uo pipefail
FIX="$1"
cd /opt/vendorsourcing || exit 1

hr() { printf '\n\033[1m══ %s\033[0m\n' "$*"; }
URL=$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2- | tr -d '"'"'"'')
q() { docker exec -i vendorsourcing-db psql "$URL" -At -F' | ' -c "$1" </dev/null 2>&1; }

hr "1 · what systemd says"
systemctl show vendorsourcing-worker \
  -p NRestarts -p Result -p ExecMainStatus -p ExecMainCode \
  -p ActiveEnterTimestamp -p MemoryCurrent -p MemoryPeak 2>/dev/null | sed 's/^/  /'

hr "2 · how it died"
# "Main process exited" carries the signal or exit code. A SIGKILL (9) with
# nothing else is the OOM killer; a non-zero exit code is the process giving
# up on its own, and the lines just before it say why.
sudo journalctl -u vendorsourcing-worker --since today --no-pager 2>/dev/null \
  | grep -nE 'Main process exited|Failed with result|Scheduled restart|Killed|signal=' \
  | tail -20 | sed 's/^/  /' || echo "  (nothing)"

hr "3 · what it said just before each death"
sudo journalctl -u vendorsourcing-worker --since today --no-pager -o cat 2>/dev/null \
  | grep -iE 'FATAL|unhandled|rejection|heap|out of memory|ERROR|Cannot|undefined is not' \
  | sort | uniq -c | sort -rn | head -15 | sed 's/^/  /' || echo "  (nothing)"

hr "4 · was it the OOM killer?"
n=$(sudo journalctl -k --since today --no-pager 2>/dev/null \
      | grep -ci 'oom-kill\|Killed process' || echo 0)
echo "  kernel OOM kills today: $n"
[ "${n:-0}" != "0" ] && sudo journalctl -k --since today --no-pager 2>/dev/null \
  | grep -i 'Killed process' | tail -5 | sed 's/^/    /'
echo
free -m | sed 's/^/  /'
swapon --show 2>/dev/null | sed 's/^/  /' || echo "  no swap"

hr "5 · the stranded rows"
q "select status, count(*)::text from osm_queue group by status order by 2 desc" \
  | sed 's/^/  /'
echo
q "select 'oldest claim still crawling',
          coalesce(to_char(min(claimed_at),'HH24:MI:SS'),'-'),
          count(*)::text
     from osm_queue where status = 'crawling'" | sed 's/^/  /'
echo
q "select 'attempts', attempts::text, count(*)::text
     from osm_queue where status = 'crawling'
    group by attempts order by attempts" | sed 's/^/  /'

hr "6 · the yield so far"
q "select 'read', count(*)::text from osm_queue where status in ('done','failed')
   union all
   select 'found', count(*)::text from osm_queue where found_email is not null
   union all
   select 'failed', count(*)::text from osm_queue where status = 'failed'" \
  | sed 's/^/  /'

if [ "$FIX" != "yes" ]; then
  echo
  echo "  Re-run with --fix to release the stranded rows."
  exit 0
fi

hr "7 · releasing them"
# Under three attempts: back to 'ready', so the worker takes them again.
# Three or more: marked failed, because a row that has killed the worker
# three times should not be handed back a fourth.
q "update osm_queue
      set status = 'ready', claimed_at = null
    where status = 'crawling' and attempts < 3" | sed 's/^/  back to ready: /'
q "update osm_queue
      set status = 'failed', claimed_at = null, crawled_at = now(),
          error = 'abandoned after ' || attempts || ' attempts'
    where status = 'crawling' and attempts >= 3" | sed 's/^/  marked failed: /'
echo
q "select status, count(*)::text from osm_queue group by status order by 2 desc" \
  | sed 's/^/  /'
REMOTE

cat <<'EOF'

── note ──
  Releasing them is a patch, not a fix. Nothing in the worker reclaims a row
  whose process died, so this will happen again on the next crash. The code
  change is a reclaim at the start of each drain cycle — any row 'crawling'
  for more than fifteen minutes goes back by itself — which I will send once
  we know what the nine crashes were.
EOF

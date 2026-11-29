#!/usr/bin/env bash
# wire.sh — replaces apply-queue.sh. Applies and verifies every wiring point,
# then builds and deploys.
#
#   ./wire.sh            check and apply, report, build, deploy
#   ./wire.sh --check     report only; change nothing
#
# Run from ~/vendorsourcing.
#
# WHY THIS EXISTS
#
# apply-queue.sh decided an edit was already applied with:
#
#     grep -qF -- "$repl" "$file"
#
# Most replacements are several lines long and start with the anchor line.
# grep -F treats a multi-line pattern as a LIST of patterns and matches if any
# single one is found — so it found the anchor, declared the edit already done,
# and skipped it. Silently, with a tick.
#
# Everything below compares whole blocks as exact substrings, and every check
# is on the thing that must be true afterwards (a symbol being referenced),
# not on a line of text that might coincidentally exist.
#
# Nothing is built unless every point is resolved.

set -uo pipefail

CHECK=no
[ "${1:-}" = "--check" ] && CHECK=yes

BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem

[ -f package.json ] || { echo "run this from ~/vendorsourcing"; exit 1; }

export WIRE_CHECK="$CHECK"

python3 - <<'PY'
import os, re, sys

CHECK = os.environ.get('WIRE_CHECK') == 'yes'
rows = []

def ok(m):   rows.append(('ok', m))
def did(m):  rows.append(('did', m))
def miss(m): rows.append(('miss', m))

def rd(p):
    with open(p, encoding='utf-8') as f: return f.read()

def wr(p, s):
    if not CHECK:
        with open(p, 'w', encoding='utf-8') as f: f.write(s)

def after_line(s, needle, newtext):
    """Put newtext on its own line directly after the line holding needle."""
    if s.count(needle) != 1: return None
    i = s.find(needle)
    j = s.find('\n', i)
    if j < 0: return None
    return s[:j+1] + newtext + '\n' + s[j+1:]


# ── 1 · src/worker/crawl.ts — export the two helpers ──────────────
P = 'src/worker/crawl.ts'
if not os.path.exists(P):
    miss('crawl.ts missing')
else:
    s = rd(P); before = s
    for fn in ('loadRefSets', 'harvest'):
        if re.search(r'\bexport\s+async\s+function\s+%s\b' % fn, s):
            ok('crawl.ts — %s exported' % fn)
            continue
        m = re.search(r'(?<!export )\basync\s+function\s+%s\b' % fn, s)
        if not m:
            miss('crawl.ts — no `async function %s` found' % fn)
            continue
        s = s[:m.start()] + 'export ' + s[m.start():]
        did('crawl.ts — exported %s' % fn)
    if s != before: wr(P, s)


# ── 2 · src/api/index.ts — register the routes ────────────────────
P = 'src/api/index.ts'
if not os.path.exists(P):
    miss('api/index.ts missing')
else:
    s = rd(P); before = s

    if "routes/osm.js" in s:
        ok('api/index.ts — osm import present')
    else:
        t = after_line(s, "import noteRoutes from './routes/notes.js';",
                          "import osmRoutes from './routes/osm.js';")
        if t is None:
            ms = list(re.finditer(r"^import \w+ from '\./routes/[^']+';$", s, re.M))
            if ms:
                t = (s[:ms[-1].end()] + "\nimport osmRoutes from './routes/osm.js';"
                     + s[ms[-1].end():])
        if t is None:
            miss('api/index.ts — could not place the import')
        else:
            s = t; did('api/index.ts — added the import')

    # The check that matters: is the plugin actually registered? A line of
    # text existing somewhere is not the same thing.
    if re.search(r'register\(\s*osmRoutes\s*\)', s):
        ok('api/index.ts — routes registered')
    else:
        ms = list(re.finditer(r"^(\s*)await app\.register\(\w+Routes\);$", s, re.M))
        if not ms:
            miss('api/index.ts — no `await app.register(xRoutes);` to follow')
        else:
            last = ms[-1]
            s = (s[:last.end()] + "\n" + last.group(1)
                 + "await app.register(osmRoutes);" + s[last.end():])
            did('api/index.ts — registered osmRoutes')

    if s != before: wr(P, s)


# ── 3 · src/worker/index.ts — drain the queue when idle ───────────
LOOP = """  // Sites released from the harvest queue. Same deal as the backlog
  // above: no Google call, so it is pure upside and should never wait for
  // someone to notice. Only ever has work when Run has released some.
  const osm = await pendingOsmOrgs();
  for (const o of osm) {
    if (stopping) break;
    log(`osm queue: ${o.n} sites for org ${o.org_id.slice(0, 8)}`);
    await beat('crawling', undefined, `${o.n} sites from the queue`);
    for (;;) {
      if (stopping) break;
      const r = await runOsmCrawl({ ...crawlDefaults(), orgId: o.org_id,
                                    log: (m) => log(`  osm ${m}`) });
      if (r.sitesCrawled === 0) break;
      log(`  osm batch — ${r.sitesCrawled} sites, ${r.withEmail} found, `
        + `${r.vendorsCreated} new contractors, ${r.failed} failed`);
    }
  }

  return backlog.length > 0 || osm.length > 0;"""

P = 'src/worker/index.ts'
if not os.path.exists(P):
    miss('worker/index.ts missing')
else:
    s = rd(P); before = s

    if "from './osm.js'" in s:
        ok('worker/index.ts — osm import present')
    else:
        t = after_line(s, "import { runCrawl } from './crawl.js';",
                          "import { runOsmCrawl, pendingOsmOrgs } from './osm.js';")
        if t is None:
            ms = list(re.finditer(r"^import .*from '\./crawl\.js';$", s, re.M))
            if ms:
                t = (s[:ms[-1].end()]
                     + "\nimport { runOsmCrawl, pendingOsmOrgs } from './osm.js';"
                     + s[ms[-1].end():])
        if t is None:
            miss('worker/index.ts — could not place the import')
        else:
            s = t; did('worker/index.ts — added the import')

    if 'pendingOsmOrgs(' in s.replace("import { runOsmCrawl, pendingOsmOrgs } from './osm.js';", ''):
        ok('worker/index.ts — drain loop present')
    else:
        anchor = '  return backlog.length > 0;'
        n = s.count(anchor)
        if n != 1:
            miss('worker/index.ts — `return backlog.length > 0;` found %d times' % n)
        else:
            s = s.replace(anchor, LOOP, 1)
            did('worker/index.ts — drain loop added')

    if s != before: wr(P, s)


# ── 4 · the web side ──────────────────────────────────────────────
# Every map keyed by tab needs a 'queue' member, wherever it lives. Found by
# shape rather than by file, so a map I have not seen is still caught.
QUEUE_LABEL    = 'Queue'
QUEUE_SUBTITLE = 'Sites waiting to be read. Free — these are websites, not searches.'

def queue_value(inner):
    """Mirror whatever the existing `search` member looks like."""
    m = re.search(r"""search\s*:\s*(['"])(.*?)\1""", inner, re.S)
    if not m:
        return "'%s'" % QUEUE_LABEL
    v = m.group(2)
    if v.startswith('/'):
        return "'/queue'"
    if ' ' in v.strip():
        return "'%s'" % QUEUE_SUBTITLE
    return "'%s'" % QUEUE_LABEL

def new_body(inner):
    """The object-literal body with a queue member appended, or None if it
    already has one."""
    if re.search(r"""(^|[\s,{])["']?queue["']?\s*:""", inner):
        return None

    body = inner.rstrip()
    tail = inner[len(body):]
    if not body.endswith(',') and not body.endswith('{'):
        body += ','

    lines = [l for l in inner.split('\n') if l.strip()]
    indent = re.match(r'\s*', lines[-1]).group(0) if lines else '    '

    return body + '\n' + indent + 'queue: ' + queue_value(inner) + ',' + tail

targets = []
for root, dirs, files in os.walk('web/src'):
    dirs[:] = [d for d in dirs if d != 'node_modules']
    for f in files:
        if f.endswith(('.ts', '.tsx')):
            targets.append(os.path.join(root, f))

for p in sorted(targets):
    s = rd(p); before = s
    rel = p.replace('web/src/', '')

    # TabId union
    m = re.search(r"(\btype\s+TabId\s*=\s*)([^;]+);", s)
    if m:
        body = m.group(2)
        if "'queue'" in body or '"queue"' in body:
            ok('%s — TabId has queue' % rel)
        elif not re.search(r"""['"][a-z]+['"]""", body):
            miss('%s — TabId is derived, add queue to its source by hand' % rel)
        else:
            s = s[:m.start(2)] + body.rstrip() + " | 'queue'" + s[m.end(2):]
            did('%s — TabId gained queue' % rel)

    # Record<TabId, …> = { … }   and   { … }[tab]
    #
    # All matches are collected first, then applied LAST to FIRST. Editing
    # front to back would shift every offset after the one just changed, and
    # re-scanning from the top after each edit re-finds the one already done.
    for pat, kind in (
        (r"Record<\s*TabId\s*,[^>]*>\s*=\s*\{([^{}]*)\}", 'Record<TabId>'),
        (r"=\s*\{([^{}]*)\}\s*\[\s*tab\s*\]",             'map[tab]'),
    ):
        for m in reversed(list(re.finditer(pat, s))):
            nb = new_body(m.group(1))
            if nb is None:
                ok('%s — %s already has queue' % (rel, kind))
            else:
                s = s[:m.start(1)] + nb + s[m.end(1):]
                did('%s — %s gained queue' % (rel, kind))

    if s != before: wr(p, s)

# App.tsx — the import and the render
P = 'web/src/App.tsx'
if not os.path.exists(P):
    miss('App.tsx missing')
else:
    s = rd(P); before = s

    if 'screens/Queue' in s:
        ok('App.tsx — Queue imported')
    else:
        ms = list(re.finditer(r"^import \w+ from '\./screens/\w+';$", s, re.M))
        if not ms:
            miss("App.tsx — no `import X from './screens/X';` to follow")
        else:
            s = (s[:ms[-1].end()] + "\nimport Queue from './screens/Queue';"
                 + s[ms[-1].end():])
            did('App.tsx — imported Queue')

    if re.search(r"tab === 'queue'", s):
        ok('App.tsx — Queue rendered')
    else:
        m = re.search(r"^([ \t]*)\{tab === '(\w+)'(\s*)&& <(\w+) />\}", s, re.M)
        if not m:
            miss('App.tsx — no `{tab === \'x\' && <X />}` line to copy')
        else:
            pad = m.group(3)
            line = "%s{tab === 'queue'%s&& <Queue />}" % (m.group(1), pad)
            s = s[:m.end()] + '\n' + line + s[m.end():]
            did('App.tsx — rendered Queue')

    if s != before: wr(P, s)


# ── report ────────────────────────────────────────────────────────
G, Y, R, Z = '\033[32m', '\033[33m', '\033[31m', '\033[0m'
print('\n%swiring%s' % ('\033[1m', Z))
for kind, msg in rows:
    if kind == 'ok':   print('  %s✓%s %s' % (G, Z, msg))
    elif kind == 'did':print('  %s+%s %s' % (Y, Z, msg))
    else:              print('  %s•%s %s' % (R, Z, msg))

bad = [m for k, m in rows if k == 'miss']
applied = [m for k, m in rows if k == 'did']
print('\n  %d already in place, %d applied, %d unresolved'
      % (len([1 for k, _ in rows if k == 'ok']), len(applied), len(bad)))

if bad:
    print('\n  %sUnresolved — nothing will be built.%s' % (R, Z))
    sys.exit(2)
if CHECK:
    print('\n  --check: nothing was written.')
    sys.exit(3)
PY

rc=$?
if [ "$rc" = 2 ]; then
  echo
  echo "Paste the list above and I will do those by hand."
  exit 1
fi
[ "$rc" = 3 ] && exit 0
[ "$rc" != 0 ] && { echo "wiring step failed ($rc)"; exit 1; }

printf '\n\033[1mthe worker'"'"'s idle path, for the record\033[0m\n'
grep -n 'pendingOsmOrgs\|backlog.length' src/worker/index.ts | sed 's/^/  /'

printf '\n\033[1mbuilding\033[0m\n'
npm run build || { echo "api build failed — nothing was sent"; exit 1; }
( cd web && npm run build ) || { echo "web build failed — nothing was sent"; exit 1; }

printf '\n\033[1msending\033[0m\n'
rsync -av --delete --exclude '.env' --exclude 'node_modules' --exclude 'dist' \
  -e "ssh -4 -i $KEY" \
  web db src test infra docs package.json package-lock.json \
  "$BOX:/opt/vendorsourcing/"

printf '\n\033[1mdeploying\033[0m\n'
ssh -4 -i "$KEY" "$BOX" 'cd /opt/vendorsourcing && ./infra/scripts/deploy.sh'

printf '\n\033[1mdone\033[0m\n'
echo "  Open the app — there should be a Queue tab."

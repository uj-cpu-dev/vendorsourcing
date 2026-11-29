# Wiring — six small edits

Three new files drop in as they are. These six existing files each need a
few lines. Nothing is removed, and the Google sweep path is untouched.

---

## 1 · `src/worker/crawl.ts` — two words

`harvest()` and `loadRefSets()` are pure and already do exactly what the new
path needs. Export them rather than copying them.

```diff
-async function loadRefSets(c: pg.PoolClient, orgId: string): Promise<RefSets> {
+export async function loadRefSets(c: pg.PoolClient, orgId: string): Promise<RefSets> {
```

```diff
-async function harvest(
+export async function harvest(
```

That is the whole change to the existing crawler.

---

## 2 · `src/api/index.ts` — register the routes

```diff
 import noteRoutes from './routes/notes.js';
+import osmRoutes from './routes/osm.js';
```

```diff
   await app.register(noteRoutes);
+  await app.register(osmRoutes);
```

---

## 3 · `src/worker/index.ts` — drain the queue when idle

Import alongside the others:

```diff
 import { runCrawl } from './crawl.js';
+import { runOsmCrawl, pendingOsmOrgs } from './osm.js';
```

Then, in the function that handles having no job to run — immediately
**after** the existing `crawl backlog` loop and **before** its
`return backlog.length > 0;`:

```ts
  // Sites released from the harvest queue. Same deal as the backlog above:
  // no Google call, so it is pure upside and should never wait for someone
  // to notice. Released in batches by the Run button, so this only has work
  // when it has been asked for.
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
```

and change the return so an osm batch also counts as having done something:

```diff
-  return backlog.length > 0;
+  return backlog.length > 0 || osm.length > 0;
```

`crawlDefaults` is already imported in that file.

---

## 4 · `web/src/lib/route.ts` — add the tab id

Find the `TabId` union and add `'queue'`:

```diff
-export type TabId = 'overview' | 'vendors' | 'search' | 'news' | 'settings';
+export type TabId = 'overview' | 'vendors' | 'search' | 'queue' | 'news' | 'settings';
```

---

## 5 · `web/src/components/AppShell.tsx` — one nav item

Add to the `Main menu` group, after `search`:

```diff
       { id: 'search', label: 'Sourcing', Icon: Search,
         hint: '...' },
+      { id: 'queue', label: 'Queue', Icon: ListChecks,
+        hint: 'Sites waiting to be read' },
```

and to the lucide import at the top of the file:

```diff
-import { Users, Search, LayoutDashboard, Newspaper, Cog } from 'lucide-react';
+import { Users, Search, LayoutDashboard, Newspaper, Cog, ListChecks } from 'lucide-react';
```

(keep whatever else is already in that import; just add `ListChecks`)

---

## 6 · `web/src/App.tsx` — show the screen

```diff
 import News from './screens/News';
+import Queue from './screens/Queue';
```

In the `page` map:

```diff
   search:   'Sourcing',
+  queue:    'Queue',
```

In the `subtitle` map:

```diff
   search:   'Pick a trade and a place. Nothing is spent until you press the button.',
+  queue:    'Sites waiting to be read. Free — these are websites, not searches.',
```

And with the other tab renders:

```diff
   {tab === 'news'     && <News />}
+  {tab === 'queue'    && <Queue />}
```

---

## Deploy

```bash
cd ~/vendorsourcing
rsync -av --delete --exclude '.env' --exclude 'node_modules' --exclude 'dist' \
  -e "ssh -4 -i ~/.ssh/vendorsourcing.pem" \
  web db src test infra docs package.json package-lock.json \
  ubuntu@app.minimaxproperties.com:/opt/vendorsourcing/

ssh -4 -i ~/.ssh/vendorsourcing.pem ubuntu@app.minimaxproperties.com \
  'cd /opt/vendorsourcing && ./infra/scripts/deploy.sh'
```

---

## One assumption to check

`web/src/screens/Queue.tsx` calls your api helper as:

```ts
api<T>('/api/osm/run', { method: 'POST', body: { n: size } })
```

If your `api()` wants `body` already stringified, change the three call
sites to `body: JSON.stringify({ ... })`. Everything else is plain fetch.

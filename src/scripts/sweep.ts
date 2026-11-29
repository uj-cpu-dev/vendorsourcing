#!/usr/bin/env node
/**
 * Run a sourcing sweep from the command line.
 *
 *   npm run sweep -- --dry-run              # plan only, spends nothing
 *   npm run sweep -- --limit 5              # 5 town-trades, for a pilot
 *   npm run sweep -- --templates 2 --pages 1
 *
 * Exists so the pipeline is usable and measurable before the REST API and the
 * frontend arrive. When the API lands it becomes another way to start the same
 * job — this stays as the operator's tool.
 */
import { runSweep } from '../worker/sweep.js';
import { ownerPool, closePools } from '../lib/db.js';
import { env } from '../lib/env.js';

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i > -1 ? argv[i + 1] : undefined;
};
const has = (name: string) => argv.includes(`--${name}`);

const limit = flag('limit') ? Number(flag('limit')) : undefined;
const templates = flag('templates') ? Number(flag('templates')) : undefined;
const pages = flag('pages') ? Number(flag('pages')) : undefined;
const dryRun = has('dry-run');

const org = await ownerPool.query<{ id: string; name: string }>(
  'select id, name from organisations order by created_at limit 1');
if (!org.rows[0]) { console.error('No organisation exists.'); await closePools(); process.exit(1); }
const { id: orgId, name } = org.rows[0];

// Show what this will cost BEFORE spending anything.
const usage = await ownerPool.query<{ used: number }>(
  `select coalesce(queries_used,0)::int as used from api_usage
    where org_id=$1 and year_month = to_char(now(),'YYYY-MM')`, [orgId]);
const used = usage.rows[0]?.used ?? 0;
const budget = env.MONTHLY_QUERY_BUDGET;
const pending = await ownerPool.query<{ n: number }>(
  `select count(*)::int n from town_trades
    where org_id=$1 and status in ('pending','deferred')`, [orgId]);

const tpl = templates ?? env.TEMPLATES_PER_PASS;
const pg_ = pages ?? env.MAX_PAGES;
const per = tpl * pg_;

console.log(`
  org            ${name}
  pending        ${pending.rows[0]!.n.toLocaleString()} town-trades
  budget         ${used}/${budget} used this month, ${budget - used} left
  per town-trade ${tpl} templates x ${pg_} page(s) = ${per} queries
  this run       up to ${Math.floor((budget - used) / per).toLocaleString()} town-trades${limit ? `, capped at ${limit}` : ''}
  ${dryRun ? '\n  DRY RUN — no Google calls, no budget spent\n' : ''}`);

const t0 = Date.now();
const r = await runSweep({
  orgId, limit, templates, maxPages: pages, dryRun,
  log: (m) => console.log(m),
});

console.log(`
  ----------------------------------------------------------------
  town-trades      ${r.townTrades}
  queries spent    ${r.queriesSpent}
  places returned  ${r.placesReturned}
  vendors saved    ${r.vendorsSaved}
  queued to crawl  ${r.crawlQueued}
  elapsed          ${((Date.now() - t0) / 1000).toFixed(1)}s
  stopped because  ${r.stoppedBecause}`);

if (Object.keys(r.rejections).length) {
  console.log(`\n  Rejected, and why`);
  console.log('  ' + '-'.repeat(56));
  for (const [k, v] of Object.entries(r.rejections).sort((a, b) => b[1] - a[1])) {
    console.log(`    ${k.padEnd(46)} ${String(v).padStart(5)}`);
  }
}

if (r.placesReturned > 0) {
  const yieldPer = (r.vendorsSaved / Math.max(1, r.townTrades)).toFixed(1);
  console.log(`\n  Yield: ${yieldPer} qualified vendors per town-trade` +
              `  (planning estimate was 6)`);
}
console.log();

await closePools();

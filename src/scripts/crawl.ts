#!/usr/bin/env node
/**
 * Crawl the pending queue for published email addresses.
 *
 *   npm run crawl                        # up to MAX_CRAWL_PER_JOB sites
 *   npm run crawl -- --limit 20          # a pilot
 *   npm run crawl -- --strict            # named humans only (loses ~75%)
 *   npm run crawl -- --no-free           # drop gmail/yahoo
 *
 * Costs nothing at Google. The only spend here is time and politeness.
 */
import { runCrawl } from '../worker/crawl.js';
import { ownerPool, closePools } from '../lib/db.js';
import { env } from '../lib/env.js';

const argv = process.argv.slice(2);
const flag = (n: string) => { const i = argv.indexOf(`--${n}`); return i > -1 ? argv[i + 1] : undefined; };
const has = (n: string) => argv.includes(`--${n}`);

const org = await ownerPool.query<{ id: string; name: string }>(
  'select id, name from organisations order by created_at limit 1');
if (!org.rows[0]) { console.error('No organisation exists.'); await closePools(); process.exit(1); }
const { id: orgId, name } = org.rows[0];

const pending = await ownerPool.query<{ n: number }>(
  `select count(*)::int n from crawl_queue cq join vendors v on v.id = cq.vendor_id
    where cq.status='pending' and v.org_id=$1`, [orgId]);

const limit = Number(flag('limit') ?? process.env['MAX_CRAWL_PER_JOB'] ?? 150);
const concurrency = Number(flag('concurrency') ?? process.env['CRAWL_CONCURRENCY'] ?? 20);
const hostDelayMs = Number(process.env['CRAWL_HOST_DELAY_MS'] ?? 1000);

console.log(`
  org           ${name}
  pending       ${pending.rows[0]!.n.toLocaleString()} sites
  this run      up to ${limit}, concurrency ${concurrency}
  politeness    ${hostDelayMs}ms between pages of the same site
  mode          ${has('strict') ? 'STRICT (named humans only)' : 'classify and keep'}${has('no-free') ? ', free providers dropped' : ''}
`);

const t0 = Date.now();
const r = await runCrawl({
  orgId, limit, concurrency, hostDelayMs,
  timeoutMs: Number(process.env['CRAWL_TIMEOUT_MS'] ?? 15000),
  strictNamed: has('strict'),
  allowFree: !has('no-free'),
  log: (m) => console.log(m),
});

const mins = (Date.now() - t0) / 60000;
console.log(`
  ----------------------------------------------------------------
  sites crawled    ${r.sitesCrawled}
  pages fetched    ${r.pagesFetched}  (${(r.pagesFetched / Math.max(1, r.sitesCrawled)).toFixed(1)} per site)
  with an email    ${r.withEmail}
  contact form     ${r.formOnly}
  addresses kept   ${r.emailsStored}
  dropped: no MX   ${r.mxDropped}
  elapsed          ${mins.toFixed(1)} min`);

console.log(`
  Confidence
    HIGH    ${String(r.byConfidence['HIGH'] ?? 0).padStart(4)}   named person, own domain
    MEDIUM  ${String(r.byConfidence['MEDIUM'] ?? 0).padStart(4)}   shared inbox, own domain
    LOW     ${String(r.byConfidence['LOW'] ?? 0).padStart(4)}   free provider or off-domain`);

console.log(`
  MX cache: ${r.mx.hits} hits, ${r.mx.misses} lookups, ${r.mx.invalid} domains with no MX`);

if (Object.keys(r.rejections).length) {
  console.log(`\n  Addresses discarded, and why`);
  console.log('  ' + '-'.repeat(56));
  for (const [k, v] of Object.entries(r.rejections).sort((a, b) => b[1] - a[1])) {
    console.log(`    ${k.padEnd(46)} ${String(v).padStart(5)}`);
  }
  console.log(`  Only "no MX record" represents a genuine bounce risk.`);
}

// The number the whole cost model rests on.
if (r.sitesCrawled > 0) {
  const pct = (r.withEmail / r.sitesCrawled) * 100;
  console.log(`\n  Publish rate: ${pct.toFixed(0)}% of crawled vendors published an address` +
              `  (planning estimate was 50%)`);
  if (mins > 0) {
    console.log(`  Throughput:   ${(r.sitesCrawled / mins).toFixed(0)} sites/min at concurrency ${concurrency}`);
  }
}
console.log();

await closePools();

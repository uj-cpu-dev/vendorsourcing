import type pg from 'pg';
import { withOwner } from '../lib/db.js';
import { env } from '../lib/env.js';
import { createMxChecker, liveMxLookup, type MxLookup } from './mx.js';
import {
  CONTACT_PATHS, USER_AGENTS, extractAddresses, evaluateAddress,
  byConfidence, rankScore, type RefSets, type EvaluatedEmail,
} from './email.js';
import type { FetchLike } from './places.js';
import { envCount, safeNum } from '../lib/num.js';

/**
 * Visit each vendor's own website and record the addresses actually published
 * there. Nothing is ever synthesised: `vendor_emails.source_url` is NOT NULL,
 * and the `app` role has no INSERT privilege on that table, so a guessed
 * address cannot enter the system even by mistake.
 *
 * v3's crawl (L833) stops at the first page that yields a HIGH-confidence
 * address, not the first page with any address. Most small contractors publish
 * only info@, so most vendors walk all 14 paths — that is roughly 7x the
 * fetches of v1 and it is the dominant cost of a sweep.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Hard ceiling on a fetched page. A contact page is tens of kB; anything
 *  past this is not one, and regexing it is where the CPU went. */
const MAX_BODY = 2_000_000;

export interface CrawlOptions {
  orgId: string;
  jobId?: string;
  limit?: number;
  concurrency?: number;
  strictNamed?: boolean;
  allowFree?: boolean;
  fetchFn?: FetchLike;
  mxLookup?: MxLookup;
  hostDelayMs?: number;
  timeoutMs?: number;
  log?: (msg: string) => void;
}

export interface CrawlResult {
  sitesCrawled: number;
  withEmail: number;
  formOnly: number;
  emailsStored: number;
  mxDropped: number;
  pagesFetched: number;
  byConfidence: Record<string, number>;
  rejections: Record<string, number>;
  mx: { hits: number; misses: number; valid: number; invalid: number };
}

export async function loadRefSets(c: pg.PoolClient, orgId: string): Promise<RefSets> {
  const q = async (table: string, col: string) => {
    const r = await c.query<Record<string, string>>(
      `select ${col} as v from ${table} where org_id is null or org_id = $1`, [orgId]);
    return new Set(r.rows.map((x) => String(x['v']).toLowerCase()));
  };
  return {
    noiseDomains: await q('noise_domains', 'domain'),
    blockedDomains: await q('blocked_domains', 'domain'),
    undeliverablePrefixes: await q('undeliverable_prefixes', 'prefix'),
    rolePrefixes: await q('role_prefixes', 'prefix'),
    disposableDomains: await q('disposable_domains', 'domain'),
    freeEmailDomains: await q('free_email_domains', 'domain'),
  };
}

/** v3 L644: 200 + an HTML content type, otherwise treat as empty. */
async function fetchPage(
  url: string, doFetch: FetchLike, timeoutMs: number,
): Promise<string> {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await doFetch(url, {
        redirect: 'follow',
        signal: ctl.signal,
        headers: {
          'User-Agent': USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)]!,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      if (res.status !== 200) return '';
      const ct = (res.headers.get('content-type') ?? '').toLowerCase();
      if (!ct.includes('html') && !ct.includes('xhtml')) return '';
      if (Number(res.headers.get('content-length') ?? 0) > MAX_BODY) return '';
      const body = await res.text();
      return body.length > MAX_BODY ? body.slice(0, MAX_BODY) : body;
    } finally { clearTimeout(timer); }
  } catch {
    return '';
  }
}

/** One vendor: walk the contact paths until a HIGH address or the list ends. */
export async function harvest(
  website: string, siteDomain: string, sets: RefSets, opts: CrawlOptions,
  bump: (k: string) => void,
): Promise<{ found: (EvaluatedEmail & { sourceUrl: string })[]; pages: number; lastPage: string }> {
  const doFetch = opts.fetchFn ?? (globalThis.fetch as FetchLike);
  const delay = safeNum(opts.hostDelayMs, 1000, 0);
  const timeout = safeNum(opts.timeoutMs, 15_000);

  const base = /^https?:\/\//i.test(website) ? website : 'https://' + website;
  let origin: string;
  try { origin = new URL(base).origin; } catch { return { found: [], pages: 0, lastPage: '' }; }

  const seen = new Set<string>();
  const found: (EvaluatedEmail & { sourceUrl: string })[] = [];
  let pages = 0;
  let lastPage = '';

  for (const path of CONTACT_PATHS) {
    if (found.length && found[0]!.confidence === 'HIGH') break;

    const url = origin + path;
    const html = await fetchPage(url, doFetch, timeout);
    pages++;
    // v3 L854 sleeps after EVERY fetch, including ones that returned nothing.
    // Same host, so this is the per-host politeness delay.
    await sleep(delay);
    if (!html) continue;
    if (path) lastPage = url;

    for (const raw of extractAddresses(html)) {
      if (seen.has(raw)) continue;
      seen.add(raw);
      const { email, reason } = evaluateAddress(raw, siteDomain, sets, {
        strictNamed: opts.strictNamed ?? false,
        allowFree: opts.allowFree ?? true,
      });
      if (email) found.push({ ...email, sourceUrl: url });
      else bump(reason);
    }
    found.sort(byConfidence);
  }

  return { found, pages, lastPage };
}

export async function runCrawl(opts: CrawlOptions): Promise<CrawlResult> {
  const log = opts.log ?? (() => {});
  const concurrency = opts.concurrency ?? 20;
  const result: CrawlResult = {
    sitesCrawled: 0, withEmail: 0, formOnly: 0, emailsStored: 0, mxDropped: 0,
    pagesFetched: 0, byConfidence: {}, rejections: {},
    mx: { hits: 0, misses: 0, valid: 0, invalid: 0 },
  };
  const bump = (k: string) => { result.rejections[k] = (result.rejections[k] ?? 0) + 1; };

  return withOwner(async (c) => {
    const sets = await loadRefSets(c, opts.orgId);
    const mx = createMxChecker(c, opts.mxLookup ?? liveMxLookup);

    // Best-first: rating desc, reviews desc. The job stops when the target is
    // met, so claim order decides which vendors reach the sheet.
    const claim = await c.query<{
      id: string; vendor_id: string; website: string; domain: string;
      name: string; job_id: string; pri_rating: string | null; pri_reviews: number | null;
    }>(
      `update crawl_queue q set status='crawling', claimed_at=now(), attempts=attempts+1
        where q.id in (
          select cq.id from crawl_queue cq
            join vendors v on v.id = cq.vendor_id
           where cq.status = 'pending' and v.org_id = $1
             ${opts.jobId ? 'and cq.job_id = $3' : ''}
           order by cq.pri_rating desc nulls last, cq.pri_reviews desc nulls last, cq.created_at
           for update of cq skip locked
           limit $2)
       returning q.id, q.vendor_id, q.job_id, q.pri_rating, q.pri_reviews,
         (select website from vendors where id=q.vendor_id) as website,
         (select domain  from vendors where id=q.vendor_id) as domain,
         (select name    from vendors where id=q.vendor_id) as name`,
      opts.jobId ? [opts.orgId, opts.limit ?? 150, opts.jobId]
                 : [opts.orgId, opts.limit ?? 150]);

    if (claim.rows.length === 0) { log('  nothing pending to crawl'); return result; }
    log(`  crawling ${claim.rows.length} sites, concurrency ${concurrency}`);

    // The ORDER BY in the claim decides WHICH rows are taken, not the order
    // they come back in — UPDATE ... RETURNING has no ordering guarantee. Sort
    // explicitly, because the job stops when the email target is met and the
    // order therefore decides which vendors actually reach the sheet.
    const queue = [...claim.rows].sort((a, b) =>
      (Number(b.pri_rating ?? 0) - Number(a.pri_rating ?? 0)) ||
      ((b.pri_reviews ?? 0) - (a.pri_reviews ?? 0)));

    // Distinct vendors are distinct hosts, so they run in parallel; the 1s
    // delay is only ever between pages of the SAME site.
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (;;) {
        const row = queue.shift();
        if (!row) break;

        if (!row.website) {
          await c.query(`update crawl_queue set status='skipped' where id=$1`, [row.id]);
          await c.query(
            `update vendors set system_notes = system_notes || $2 where id = $1`,
            [row.vendor_id, ['no website listed']]);
          result.sitesCrawled++; result.formOnly++;
          continue;
        }

        const { found, pages, lastPage } =
          await harvest(row.website, row.domain ?? '', sets, opts, bump);
        result.pagesFetched += pages;
        result.sitesCrawled++;

        // MX last: it is the only check that costs DNS, so it runs on the
        // handful that survived everything else.
        const kept: (EvaluatedEmail & { sourceUrl: string })[] = [];
        for (const e of found.slice(0, 3)) {
          const domain = e.address.split('@')[1]!;
          if (await mx.check(domain)) kept.push(e);
          else { result.mxDropped++; bump('no MX record - would bounce'); }
        }

        if (kept.length === 0) {
          await c.query(
            `update vendors set system_notes = system_notes || $2 where id = $1`,
            [row.vendor_id,
             [`NO EMAIL PUBLISHED - contact form: ${lastPage || row.website}`]]);
          await c.query(`update crawl_queue set status='done' where id=$1`, [row.id]);
          result.formOnly++;
          log(`    ${row.name.slice(0, 34).padEnd(34)} form only`);
          continue;
        }

        for (const e of kept) {
          await c.query(
            `insert into vendor_emails
               (vendor_id, address, source_url, kind, confidence, rank_score,
                from_mailto, mx_valid, verified_at)
             values ($1,$2,$3,$4,$5,$6,false,true,now())
             on conflict (vendor_id, address) do update
               set kind = excluded.kind, confidence = excluded.confidence,
                   rank_score = excluded.rank_score, mx_valid = true,
                   verified_at = now()`,
            [row.vendor_id, e.address, e.sourceUrl, e.kind, e.confidence,
             rankScore(e.kind, e.confidence)]);
          result.emailsStored++;
          result.byConfidence[e.confidence] = (result.byConfidence[e.confidence] ?? 0) + 1;
        }

        await c.query(
          `update vendors set system_notes = system_notes || $2 where id = $1`,
          [row.vendor_id, [`found on ${kept[0]!.sourceUrl}`]]);
        await c.query(`update crawl_queue set status='done' where id=$1`, [row.id]);
        await c.query('select record_crawl_result($1,$2,$3,$4,$5,null)',
          [row.job_id, row.id, 'done', kept.length, kept.length]);

        result.withEmail++;
        log(`    ${row.name.slice(0, 34).padEnd(34)} ${kept[0]!.address.padEnd(34)} ${kept[0]!.confidence}`);
      }
    });

    await Promise.all(workers);
    result.mx = mx.stats();
    return result;
  });
}

export const crawlDefaults = () => ({
  concurrency: envCount('CRAWL_CONCURRENCY', 20),
  hostDelayMs: envCount('CRAWL_HOST_DELAY_MS', 1000, 0),
  timeoutMs: envCount('CRAWL_TIMEOUT_MS', 15000),
  limit: envCount('MAX_CRAWL_PER_JOB', 150),
  strictNamed: false,
  allowFree: true,
  orgId: '',
  ...(env.NODE_ENV === 'test' ? { hostDelayMs: 0 } : {}),
});

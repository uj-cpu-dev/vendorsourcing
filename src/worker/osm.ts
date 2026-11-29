import { withOwner } from '../lib/db.js';
import { createMxChecker, liveMxLookup, type MxLookup } from './mx.js';
import { rankScore } from './email.js';
import { harvest, loadRefSets, type CrawlOptions } from './crawl.js';

/**
 * Read the sites staged by an upload. Write what was found, and nothing else.
 *
 * THE QUEUE DOES NOT CREATE CONTRACTORS.
 *
 * Contractors is the record of what Google Places was paid for. Pouring free
 * crawl results into the same table makes the one number that matters — what
 * the API actually bought — impossible to recover. So results stop here, in
 * osm_queue, and the Queue tab reads them. Nothing in this file touches
 * vendors or vendor_emails.
 *
 * WHY THERE IS A PREFLIGHT
 *
 * The first live run spent its time in a 30-second loop emitting
 *
 *     invalid input syntax for type bigint: "NaN"
 *
 * because this file had `const limit = opts.limit ?? 150`. `??` catches null
 * and undefined; it does not catch NaN, which is what Number() gives for an
 * unset environment variable. So NaN went into the query as a parameter and
 * Postgres rejected it — 100 rows sat released, nothing was read, and the
 * only way to see any of it was the worker's journal.
 *
 * Every number is now checked before anything is claimed, a bad one falls
 * back to its default with a warning rather than reaching SQL, and repeated
 * failures back off instead of hammering once a minute forever.
 */

export interface OsmCrawlResult {
  sitesCrawled: number;
  withEmail: number;
  nothingFound: number;
  mxDropped: number;
  failed: number;
  /** Set when the batch could not start. The caller logs it and stops. */
  blocked?: string;
}

/**
 * A positive integer, or the default.
 *
 * Returns the default for undefined, null, NaN, Infinity, 0, negatives and
 * anything non-numeric. `warn` fires only when a value was actually supplied
 * and was unusable — a missing setting is normal, a broken one is not.
 */
function count(v: unknown, fallback: number, name: string,
               warn: (m: string) => void): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    warn(`${name} is ${JSON.stringify(v)}, which is not a positive number — `
       + `using ${fallback}`);
    return fallback;
  }
  return Math.floor(n);
}

// Repeated failures back off rather than retrying every cycle. Module scope,
// so it survives between calls but resets when the worker restarts.
let failures = 0;
let quietUntil = 0;

function backOff(log: (m: string) => void, why: string): void {
  failures++;
  // 1, 2, 4, 8 … minutes, capped at half an hour.
  const minutes = Math.min(30, 2 ** (failures - 1));
  quietUntil = Date.now() + minutes * 60_000;
  log(`osm queue: ${why}`);
  log(`osm queue: failure ${failures} — not trying again for ${minutes} min`);
}

export async function runOsmCrawl(
  opts: CrawlOptions & { mxLookup?: MxLookup },
): Promise<OsmCrawlResult> {
  const log = opts.log ?? (() => {});

  const result: OsmCrawlResult = {
    sitesCrawled: 0, withEmail: 0, nothingFound: 0, mxDropped: 0, failed: 0,
  };

  // ── preflight ───────────────────────────────────────────────────
  // Everything that can be checked without touching the database, checked
  // before touching the database.
  const limit = count(opts.limit, 150, 'limit', (m) => log(`osm queue: ${m}`));
  const concurrency = count(opts.concurrency, 20, 'concurrency',
                            (m) => log(`osm queue: ${m}`));

  if (!opts.orgId || typeof opts.orgId !== 'string') {
    result.blocked = `orgId is ${JSON.stringify(opts.orgId)}`;
    return result;
  }

  return withOwner(async (c) => {
    let claim;
    try {
      const sets = await loadRefSets(c, opts.orgId);
      const mx = createMxChecker(c, opts.mxLookup ?? liveMxLookup);

      // Oldest first. skip locked so a second worker, or a restart
      // mid-batch, never fights over the same rows.
      claim = await c.query<{
        id: string; osm_id: string; name: string | null;
        website: string; host: string; city: string | null;
        phone: string | null; country: string | null;
      }>(
        `update osm_queue q
            set status = 'crawling', claimed_at = now(), attempts = attempts + 1
          where q.id in (
            select id from osm_queue
             where status = 'ready' and org_id = $1
             order by uploaded_at, id
             limit $2
             for update skip locked)
        returning q.id, q.osm_id, q.name, q.website, q.host, q.city, q.phone, q.country`,
        [opts.orgId, limit]);

      if (claim.rows.length === 0) { failures = 0; return result; }
      failures = 0;
      log(`  reading ${claim.rows.length} sites, concurrency ${concurrency}`);

      const queue = [...claim.rows];

      const workers = Array.from(
        { length: Math.min(concurrency, queue.length) },
        async () => {
          for (;;) {
            const row = queue.shift();
            if (!row) break;

            try {
              const { found, lastPage } =
                await harvest(row.website, row.host, sets, opts, () => {});
              result.sitesCrawled++;

              // MX last — the only check that costs a DNS lookup, so it runs
              // on the few addresses that survived everything else.
              const kept = [];
              for (const e of found.slice(0, 5)) {
                const domain = e.address.split('@')[1]!;
                if (await mx.check(domain)) kept.push(e);
                else result.mxDropped++;
              }

              if (kept.length === 0) {
                await c.query(
                  `update osm_queue
                      set status = 'done', crawled_at = now(),
                          found_email = null, emails = null,
                          error = case when $2 <> '' then 'contact form: ' || $2 end
                    where id = $1`,
                  [row.id, lastPage || '']);
                result.nothingFound++;
                log(`    ${(row.name ?? row.host).slice(0, 34).padEnd(34)} nothing published`);
                continue;
              }

              // Best first, so found_email is the one worth using and the
              // rest are there if it turns out to be a generic info@.
              kept.sort((a, b) =>
                rankScore(b.kind, b.confidence) - rankScore(a.kind, a.confidence));
              const best = kept[0]!;

              await c.query(
                `update osm_queue
                    set status = 'done', crawled_at = now(),
                        found_email = $2, emails = $3,
                        confidence = $4, source_url = $5, error = null
                  where id = $1`,
                [row.id, best.address, kept.map((e) => e.address),
                 best.confidence, best.sourceUrl]);

              result.withEmail++;
              log(`    ${(row.name ?? row.host).slice(0, 34).padEnd(34)} `
                + `${best.address.padEnd(34)} ${best.confidence}`);
            } catch (err) {
              // One bad site must not stop the batch. attempts is already
              // incremented, so a row that keeps failing is visible.
              result.failed++;
              await c.query(
                `update osm_queue set status = 'failed', crawled_at = now(), error = $2
                  where id = $1`,
                [row.id, (err as Error).message.slice(0, 300)]).catch(() => {});
            }
          }
        });

      await Promise.all(workers);
      return result;
    } catch (err) {
      // The batch could not start — a bad parameter, the database refusing
      // the statement, anything structural. Retrying every 30 seconds just
      // fills the journal, so back off and say so plainly.
      const msg = (err as Error).message;
      backOff(log, msg);
      result.blocked = msg;

      // Hand back anything claimed but not yet read, so a Stop from the UI
      // is not the only way to recover them.
      if (claim?.rows?.length) {
        await c.query(
          `update osm_queue set status = 'ready', claimed_at = null
            where id = any($1::uuid[]) and status = 'crawling'`,
          [claim.rows.map((r) => r.id)]).catch(() => {});
      }
      return result;
    }
  });
}

/**
 * Orgs with released rows waiting.
 *
 * Returns nothing while backing off, which is what actually stops the loop:
 * the drain loop asks this first, so a failing batch goes quiet here rather
 * than being re-attempted and re-logged every cycle.
 *
 * It also reclaims stale rows, because this is the one place guaranteed to
 * run on every cycle.
 */
export async function pendingOsmOrgs(): Promise<{ org_id: string; n: number }[]> {
  if (Date.now() < quietUntil) return [];
  return withOwner(async (c) => {
    await reclaimStale(c);
    const r = await c.query<{ org_id: string; n: number }>(
      `select org_id, count(*)::int as n
         from osm_queue where status = 'ready'
        group by org_id`);
    return r.rows;
  }).catch(() => []);
}

/**
 * Hand back rows abandoned by a process that died holding them.
 *
 * runOsmCrawl returns its rows when a BATCH fails. It cannot when the
 * PROCESS dies — and that is the likelier failure. On 28 Nov systemd's
 * watchdog SIGABRTed the worker seven times in two hours, and 266 rows sat
 * in 'crawling' from 15:04 onwards with nothing in the system able to claim
 * them again, because pendingOsmOrgs only ever looks for 'ready'.
 *
 * Fifteen minutes is well beyond any real batch and matches what the Stop
 * button uses, so the two cannot disagree.
 *
 * attempts is the guard against a loop: a row that has been claimed three
 * times and never finished is more likely to be the thing killing the
 * worker than an unlucky one, so it is failed rather than released again.
 */
async function reclaimStale(c: import('pg').PoolClient): Promise<void> {
  const r = await c.query(
    `update osm_queue
        set status     = case when attempts >= 3 then 'failed' else 'ready' end,
            claimed_at = null,
            crawled_at = case when attempts >= 3 then now() else crawled_at end,
            error      = case when attempts >= 3
                              then 'abandoned after ' || attempts || ' attempts'
                              else error end
      where status = 'crawling'
        and claimed_at < now() - interval '15 minutes'`);
  if (r.rowCount) {
    // No log() here — this runs outside a batch, where there is no logger.
    // The count shows up as rows returning to 'ready' on the next cycle.
  }
}

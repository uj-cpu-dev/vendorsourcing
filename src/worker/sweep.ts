import type pg from 'pg';
import { withOwner } from '../lib/db.js';
import { env } from '../lib/env.js';
import { searchAllPages, type FetchLike } from './places.js';
import {
  buildLocalisedQueries, formatPlace, parsePlace, vendorPasses, reasonCode,
  type Vendor,
} from './filters.js';

/**
 * The sourcing sweep: drain town-trades off the priority queue, inside the
 * granted query budget, and turn Places results into vendors.
 *
 * Two invariants the whole cost model rests on:
 *
 *   1. NOTHING calls Google without reserve_query_budget() granting it first.
 *      The grant is atomic and per calendar month. A loop bug therefore costs
 *      at most the remaining allowance, not an invoice.
 *   2. A town-trade is NEVER re-searched. Google charges full price for
 *      identical results, and the place_id upsert would silently discard them.
 */

export interface SweepOptions {
  orgId: string;
  createdBy?: string | null;
  /**
   * Adopt a job that already exists instead of creating one.
   *
   * The API creates the job (that is where the budget is reserved, so a
   * click is atomic against a second click) and the worker daemon picks it
   * up. Passing this skips start_sweep_job entirely — reserving twice for the
   * same work is exactly the bug the reservation exists to prevent.
   */
  jobId?: string;
  /** Cap on town-trades this run, for a pilot. Default: whatever budget allows. */
  limit?: number;
  templates?: number;
  maxPages?: number;
  dryRun?: boolean;
  fetchFn?: FetchLike;
  log?: (msg: string) => void;
}

export interface SweepResult {
  jobId: string | null;
  townTrades: number;
  queriesSpent: number;
  placesReturned: number;
  vendorsSaved: number;
  crawlQueued: number;
  rejections: Record<string, number>;
  stoppedBecause: string;
}

const noop = () => {};

export async function runSweep(opts: SweepOptions): Promise<SweepResult> {
  const log = opts.log ?? noop;
  const templates = opts.templates ?? env.TEMPLATES_PER_PASS;
  const maxPages = opts.maxPages ?? env.MAX_PAGES;
  const rejections: Record<string, number> = {};
  const bump = (k: string) => { rejections[k] = (rejections[k] ?? 0) + 1; };

  const result: SweepResult = {
    jobId: null, townTrades: 0, queriesSpent: 0, placesReturned: 0,
    vendorsSaved: 0, crawlQueued: 0, rejections, stoppedBecause: 'complete',
  };

  if (!env.GOOGLE_PLACES_API_KEY && !opts.dryRun) {
    throw new Error('GOOGLE_PLACES_API_KEY is not set');
  }

  return withOwner(async (c) => {
    // Blocklist is a table, not a constant, so it is tunable without a deploy.
    const bl = await c.query<{ domain: string }>(
      `select domain from blocked_domains where org_id is null or org_id = $1`,
      [opts.orgId]);
    const blocklist = bl.rows.map((r) => r.domain);

    // ---- create the job, which reserves the budget -------------------------
    let job: { id: string; queries_granted: number; templates: number;
               min_rating: string; min_reviews: number; max_pages: number }
             | null = null;
    if (opts.jobId) {
      // Adopting a job the API already created and already reserved budget for.
      //
      // Deliberately OUTSIDE the try below. That catch turns expected
      // conditions — no budget, empty queue — into a graceful stop, and a job
      // id that does not belong to this org is neither. It is a bug or an
      // attempt, and swallowing it would make the worker silently do nothing.
      const r = await c.query(
        `select * from search_jobs where id = $1 and org_id = $2`,
        [opts.jobId, opts.orgId]);
      if (!r.rowCount) {
        throw new Error(`job ${opts.jobId} not found for org ${opts.orgId}`);
      }
      job = r.rows[0];
    }

    try {
      if (!opts.jobId) {
        // max_pages goes IN, not after: the reservation must cover
        // templates x pages, because every page is a separately billed call.
        const r = await c.query(
          `select * from start_sweep_job($1, $2, $3, $4, $5)`,
          [opts.orgId, opts.createdBy ?? null, templates, opts.limit ?? 10000, maxPages]);
        job = r.rows[0];
      }
    } catch (err) {
      const msg = (err as Error).message;
      result.stoppedBecause =
        /budget exhausted/.test(msg) ? 'monthly query budget exhausted'
        : /no pending/.test(msg) ? 'no pending town-trades — add coverage first'
        : msg;
      log(`  ${result.stoppedBecause}`);
      return result;
    }

    // Unreachable in practice — both branches above either assign or return —
    // but stated rather than asserted away, so a future edit that adds a third
    // branch fails here instead of dereferencing null mid-sweep.
    if (!job) {
      result.stoppedBecause = 'no job was created or adopted';
      log(`  ${result.stoppedBecause}`);
      return result;
    }

    result.jobId = job.id;
    const perTownTrade = job.templates * job.max_pages;
    log(`job ${job.id.slice(0, 8)}  granted ${job.queries_granted} queries` +
        `  (${job.templates} templates x ${maxPages} page(s) = ${perTownTrade}/town-trade)`);

    const minRating = Number(job.min_rating);
    const minReviews = job.min_reviews;

    // Franchise branches: the brief says keep every row and dedupe at query
    // time, so we store them all — but we only queue ONE crawl per domain per
    // job. No lost data, no budget spent fetching the same website twice.
    const crawlQueuedDomains = new Set<string>();

    // ---- drain -------------------------------------------------------------
    for (;;) {
      const claim = await c.query<{
        job_tt_id: string; town_trade_id: string; city: string; state_code: string;
        allowed_states: string[]; trade_label: string; templates: string[];
        templates_already: number; country: string; address_form: string;
        terms: string[];
      }>('select * from claim_next_town_trade($1)', [job.id]);

      const t = claim.rows[0];
      if (!t) break;

      // v3 interpolates "City, ST" as one string; there is no {state} token.
      // The FORM of that string is now per country — "Fargo, ND" in the US,
      // "Parramatta NSW" in Australia — and travels with the claim so this
      // stays a substitution rather than a lookup.
      const cityToken = formatPlace(t.address_form, t.city, t.state_code);

      // The country's OWN phrasings, and the words that country uses for this
      // trade. A UK plumber search tries "plumber" and "plumbing and heating";
      // a UK hvac search tries "heating engineer" and "gas safe engineer",
      // because contractors describe themselves as one or the other and Places
      // matches on the words.
      const queries = buildLocalisedQueries(
        t.templates, t.terms?.length ? t.terms : [t.trade_label], cityToken,
      ).slice(0, job.templates);

      let placesSeen = 0;
      let qualified = 0;
      let spent = 0;
      let fatal: string | undefined;
      const seenPlaceIds = new Set<string>();

      for (const q of queries) {
        const remaining = job.queries_granted - result.queriesSpent - spent;
        if (remaining <= 0) { result.stoppedBecause = 'granted budget spent'; break; }

        if (opts.dryRun) { spent += 1; continue; }

        const page = await searchAllPages(q, Math.min(job.max_pages, remaining), {
          apiKey: env.GOOGLE_PLACES_API_KEY!,
          fetchFn: opts.fetchFn,
          onRetry: (n, why) => log(`    retry ${n} on "${q}": ${why}`),
        });
        spent += page.pagesUsed;

        if (page.fatal) { fatal = page.fatal; break; }
        placesSeen += page.places.length;

        for (const raw of page.places) {
          const v = parsePlace(raw, cityToken);
          if (!v.placeId || seenPlaceIds.has(v.placeId)) continue;
          seenPlaceIds.add(v.placeId);

          const verdict = vendorPasses(
            v, { minRating, minReviews, allowedStates: t.allowed_states ?? [] }, blocklist);

          // Group by reason, not by value: "24 reviews" and "1 reviews" are
          // the same finding and must not fragment the counter.
          const reason = verdict.ok ? null : reasonCode(verdict.reason);
          if (reason) bump(`vendor: ${reason}`);

          // STORE IT EITHER WAY. A rejected vendor costs a row; re-buying the
          // search when a threshold is lowered costs Google queries. See
          // migration 014.
          const saved = await upsertVendor(
            c, opts.orgId, job.id, v, t.town_trade_id, verdict.ok, reason);

          if (!verdict.ok) continue;
          qualified++;
          if (saved.enqueue && v.domain && !crawlQueuedDomains.has(v.domain)) {
            crawlQueuedDomains.add(v.domain);
            await c.query(
              `insert into crawl_queue (job_id, vendor_id, host, pri_rating, pri_reviews)
               values ($1,$2,$3,$4,$5) on conflict (job_id, vendor_id) do nothing`,
              [job.id, saved.id, v.domain, v.rating || null, v.reviews]);
            result.crawlQueued++;
          } else if (v.domain) {
            bump('crawl skipped: same domain already queued');
          } else {
            bump('vendor: no website listed');
          }
        }
      }

      result.queriesSpent += spent;
      result.placesReturned += placesSeen;
      result.vendorsSaved += qualified;
      result.townTrades++;

      await c.query('select finish_town_trade($1,$2,$3,$4,$5,$6,$7)',
        [job.id, t.job_tt_id, job.templates, spent, placesSeen, qualified, fatal ?? null]);

      log(`  ${cityToken.padEnd(28)} ${t.trade_label.padEnd(20)} ` +
          `${String(qualified).padStart(3)} qualified / ${String(placesSeen).padStart(3)} seen ` +
          `(${spent} queries)`);

      if (fatal) {
        result.stoppedBecause = `Places API error: ${fatal}`;
        await c.query('select finish_job($1,$2)', [job.id, fatal]);
        await c.query('update search_jobs set rejections = $2 where id = $1',
          [job.id, JSON.stringify(rejections)]);
        return result;
      }
      if (result.queriesSpent >= job.queries_granted) {
        result.stoppedBecause = 'granted budget spent';
        break;
      }
    }

    await c.query('update search_jobs set rejections = $2 where id = $1',
      [job.id, JSON.stringify(rejections)]);

    // A DRY RUN MUST COST NOTHING. finish_job() only refunds the UNSPENT
    // grant, and a dry run marks every planned query as spent — so without
    // this, planning a sweep permanently consumed the monthly allowance.
    // Zero the spend first, then finish, and the whole grant comes back.
    if (opts.dryRun) {
      await c.query('update search_jobs set queries_spent = 0 where id = $1', [job.id]);
      result.stoppedBecause = 'dry run complete — nothing spent';
    }
    await c.query('select finish_job($1,null)', [job.id]);
    return result;
  });
}

/**
 * Upsert on (org_id, google_place_id). Re-running a search updates a vendor
 * rather than duplicating it. Returns whether this row is newly eligible for
 * crawling — an existing vendor already crawled in a previous job should not
 * be re-fetched just because it turned up again.
 */
async function upsertVendor(
  c: pg.PoolClient, orgId: string, jobId: string, v: Vendor, townTradeId: string,
  qualified: boolean, rejectReason: string | null,
): Promise<{ id: string; enqueue: boolean }> {
  const r = await c.query<{ id: string; inserted: boolean }>(
    `insert into vendors (org_id, google_place_id, name, address, city, state, phone,
                          website, domain, rating, reviews, found_in_town,
                          town_id, trade_id, first_seen_job_id, last_seen_job_id,
                          qualified, reject_reason)
     select $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, tt.town_id, tt.trade_id, $13, $13,
            $15, $16
       from town_trades tt where tt.id = $14
     on conflict (org_id, google_place_id) do update
       set name = excluded.name, address = excluded.address, phone = excluded.phone,
           website = excluded.website, domain = excluded.domain,
           rating = excluded.rating, reviews = excluded.reviews,
           last_seen_job_id = excluded.last_seen_job_id,
           qualified = excluded.qualified, reject_reason = excluded.reject_reason
     returning id, (xmax = 0) as inserted`,
    [orgId, v.placeId, v.name, v.address, v.foundIn.split(',')[0]?.trim() ?? null,
     v.state || null, v.phone || null, v.website || null, v.domain || null,
     v.rating || null, v.reviews, v.foundIn, jobId, townTradeId,
     qualified, rejectReason]);

  const row = r.rows[0]!;
  // A rejected vendor is stored but never crawled — crawling is the expensive
  // half and there is no point fetching a site we are filtering out.
  if (!qualified) return { id: row.id, enqueue: false };
  if (!row.inserted) {
    const already = await c.query(
      `select 1 from vendor_emails where vendor_id = $1 limit 1`, [row.id]);
    // Already has an address — no reason to spend a crawl on it again.
    if (already.rowCount) return { id: row.id, enqueue: false };
  }
  return { id: row.id, enqueue: true };
}

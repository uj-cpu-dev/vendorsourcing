#!/usr/bin/env node
/**
 * The worker daemon.
 *
 * This is what makes "Start search" in the browser actually do something. The
 * API creates a job row and reserves its budget — that has to be synchronous
 * so two clicks cannot spend the same allowance — and then returns. Nothing
 * searches Google in an HTTP request. This process finds those jobs and drains
 * them, for as long as it takes.
 *
 * Which means: you can close your laptop. The work is on the box.
 *
 * Design notes worth keeping:
 *
 *   - ONE job at a time, globally. Not for simplicity: two sweeps running
 *     concurrently would each hold a slice of the monthly budget while
 *     competing for the same Places quota, and a rate-limit error is charged
 *     the same as a result. Serial is both cheaper and easier to reason about.
 *
 *   - Every loop begins by releasing stale claims. A crash mid-batch leaves
 *     town-trades marked 'searching' and crawl rows marked 'crawling'; without
 *     the reaper they would be stranded until someone noticed.
 *
 *   - Crawling follows its sweep in the same pass, then any leftovers from
 *     earlier jobs. Vendors with no address are the whole point, and crawling
 *     costs nothing at Google, so it should never be the thing left undone.
 *
 *   - The loop never exits on error. A DNS blip at 3am must not leave a
 *     silently dead unit that nobody notices until the monthly target is missed.
 */
import { hostname } from 'node:os';
import * as sd from '../lib/sdnotify.js';
import { withOwner, closePools } from '../lib/db.js';
import { env } from '../lib/env.js';
import { runSweep } from './sweep.js';
import { runCrawl, crawlDefaults } from './crawl.js';
import { runOsmCrawl, pendingOsmOrgs } from './osm.js';
import { runMxBatch, pendingMxCount } from './mxqueue.js';
import { runNews, pruneNews } from './news.js';

const IDLE_MS = Number(process.env.WORKER_POLL_MS ?? 5_000);
const ERROR_BACKOFF_MS = 30_000;
/** How often to look for feeds that are due. The per-feed interval lives in
 *  the database; this is just how often we check the clock. */
const NEWS_EVERY_MS = Number(process.env.NEWS_POLL_MS ?? 10 * 60_000);
let lastNewsAt = 0;
let lastPruneAt = 0;

let stopping = false;

const log = (msg: string) =>
  console.log(`${new Date().toISOString()} ${msg}`);

/**
 * Tell the database we are alive.
 *
 * The UI reads this to distinguish "nothing is running" from "running
 * slowly" — a job at 0% looks identical either way, and until now the
 * difference was only answerable over SSH.
 *
 * Deliberately a row the worker WRITES rather than an endpoint that queries
 * systemd: a web request able to control systemd is a web request able to
 * escalate to root, and the health question does not need that power.
 */
/**
 * When the worker last did something real.
 *
 * The watchdog pings systemd from this, NOT from a bare timer. A bare timer
 * keeps pinging happily while the work loop is wedged — which is precisely
 * the failure we are trying to catch, so it would be worse than no watchdog
 * at all: it would prove liveness that does not exist.
 */
let lastProgress = Date.now();

/**
 * Tell systemd we are alive, but only if we recently were.
 *
 * Runs on its own interval so a long legitimate crawl keeps the unit healthy
 * — each batch touches `lastProgress` — while a hang stops the pings within
 * STALE_MS and systemd restarts us.
 */
const STALE_MS = 6 * 60_000;
function startWatchdog(): void {
  if (!sd.underSystemd) return;
  const t = setInterval(() => {
    if (Date.now() - lastProgress < STALE_MS) sd.alive();
    else log('watchdog: no progress recently — letting systemd restart us');
  }, 30_000);
  // Do not hold the process open on shutdown.
  t.unref();
}

/**
 * The last state we told the database about.
 *
 * Kept so the TIMER heartbeat can re-assert it. Without this the timer would
 * have to invent a state, and a worker that reports 'idle' every ten seconds
 * while it is three minutes into a crawl is a new lie replacing the old one.
 */
let lastBeat: { state: string; job?: string; note?: string } = { state: 'starting' };

/**
 * Write the heartbeat.
 *
 * `progress` distinguishes the two callers, and this is the whole fix:
 *
 *   beat(...)            from the work loop. Real progress — moves both
 *                        clocks, and the systemd watchdog with them.
 *   beat(..., false)     from the timer. Says "the process is up" and
 *                        deliberately does NOT claim progress.
 *
 * Before this, the only heartbeats were the loop ones. A crawl batch is up to
 * 150 sites at a 15-second timeout, so a healthy worker went minutes without
 * beating and the dashboard called it dead. See migration 033.
 */
async function beat(state: string, job?: string, note?: string,
                    progress = true): Promise<void> {
  if (progress) lastProgress = Date.now();
  lastBeat = { state, job, note };
  sd.status(note ? `${state} — ${note}` : state);
  try {
    await withOwner((c) => c.query(
      'select worker_beat($1,$2,$3,$4,$5,$6,$7)',
      [state, job ?? null, note ?? null, hostname(), process.pid, WORKER_VERSION,
       new Date(lastProgress)]));
  } catch (err) {
    // A failed heartbeat must never stop actual work. The UI degrading to
    // "unknown" is a far better outcome than a worker that exits because it
    // could not report that it was fine.
    log(`heartbeat failed: ${(err as Error).message}`);
  }
}

/**
 * The time-driven heartbeat.
 *
 * Ten seconds, independent of where the work loop has got to. Node is
 * asynchronous, so this fires between the awaits of a long crawl — the loop
 * was never blocking the event loop, it simply was not reporting.
 *
 * It re-asserts the last real state rather than inventing one, and passes
 * `progress = false`, so a wedged process keeps saying "up" while its
 * progress clock goes stale — which is exactly the difference the dashboard
 * needs to show amber instead of red.
 */
const BEAT_MS = 10_000;
function startHeartbeat(): void {
  const t = setInterval(() => {
    if (stopping) return;
    void beat(lastBeat.state, lastBeat.job, lastBeat.note, false);
  }, BEAT_MS);
  t.unref();
}

const WORKER_VERSION = process.env.WORKER_VERSION ?? 'day8';

interface Claimable {
  id: string;
  org_id: string;
  templates: number;
  max_pages: number;
  pending: number;
}

/**
 * Find a job to work on.
 *
 * `for update skip locked` is doing real work here: if a second worker is
 * ever started (a bad deploy, a manual run alongside the unit), it takes a
 * different row rather than duplicating this one. The heartbeat check means a
 * worker that died is not blocking its own job forever.
 */
async function claimJob(): Promise<Claimable | null> {
  return withOwner(async (c) => {
    const r = await c.query<Claimable>(`
      with candidate as (
        select j.id
          from search_jobs j
         where j.status = 'running'
           and not j.cancel_requested
           and (j.heartbeat_at is null or j.heartbeat_at < now() - interval '2 minutes')
           and exists (select 1 from job_town_trades x
                        where x.job_id = j.id and x.status = 'pending')
         order by j.created_at
         limit 1
         for update of j skip locked
      )
      update search_jobs j
         set heartbeat_at = now()
        from candidate
       where j.id = candidate.id
      returning j.id, j.org_id, j.templates, j.max_pages,
                (select count(*)::int from job_town_trades x
                  where x.job_id = j.id and x.status = 'pending') as pending`);
    return r.rows[0] ?? null;
  });
}

/** Jobs whose sweep finished but whose crawl queue still has work. */
async function pendingCrawlOrgs(): Promise<{ org_id: string; n: number }[]> {
  return withOwner(async (c) => {
    const r = await c.query<{ org_id: string; n: number }>(`
      select v.org_id, count(*)::int n
        from crawl_queue q join vendors v on v.id = q.vendor_id
       where q.status = 'pending'
       group by v.org_id`);
    return r.rows;
  });
}

async function reap(): Promise<void> {
  await withOwner(async (c) => {
    // Town-trades claimed by a worker that died.
    await c.query(`
      update job_town_trades x set status = 'pending', started_at = null
       where x.status = 'searching' and x.started_at < now() - interval '10 minutes'`);
    await c.query(`
      update town_trades tt set status = 'pending'
       where tt.status = 'searching'
         and (tt.last_searched_at is null
              or tt.last_searched_at < now() - interval '10 minutes')`);
    // Crawl rows are per-job, so the reaper is too.
    const jobs = await c.query<{ id: string }>(
      `select distinct job_id as id from crawl_queue where status = 'crawling'`);
    for (const j of jobs.rows) {
      await c.query('select reap_stale_claims($1)', [j.id]);
    }
  });
}

/**
 * Finish a job whose town-trades are all accounted for.
 *
 * finish_job() refunds the unspent grant, which matters: a job that stopped
 * early because a town had no results would otherwise hold budget it never
 * used until the month rolled over.
 */
async function settle(jobId: string): Promise<void> {
  await withOwner(async (c) => {
    const r = await c.query<{ n: number }>(
      `select count(*)::int n from job_town_trades
        where job_id = $1 and status in ('pending','searching')`, [jobId]);
    if (r.rows[0]!.n !== 0) return;

    await c.query('select finish_job($1, null)', [jobId]);
    log(`job ${jobId.slice(0, 8)} settled`);

    // Record what it produced, for the dashboard feed.
    //
    // Read AFTER finish_job so the refund has landed and `queries_spent` is
    // final — logging the granted figure would overstate every run that
    // stopped early, which is most of them.
    const j = await c.query<{
      org_id: string; queries_spent: number; done: number; found: number;
    }>(`select j.org_id, j.queries_spent,
               (select count(*)::int from job_town_trades t
                 where t.job_id = j.id and t.status = 'done')      as done,
               (select coalesce(sum(t.qualified), 0)::int from job_town_trades t
                 where t.job_id = j.id)                            as found
          from search_jobs j where j.id = $1`, [jobId]);

    const row = j.rows[0];
    if (!row) return;
    await c.query(
      `select log_event($1, 'search', $2, $3, null)`,
      [row.org_id,
       `Search finished — ${row.found} contractors found`,
       `${row.done} searches ran, ${row.queries_spent} queries spent`]);
  });
}

/**
 * Crawl until there is nothing left.
 *
 * runCrawl() claims a bounded batch and returns — that bound is what stops one
 * call holding a connection for an hour. Draining is therefore a loop, and
 * without it a sweep that queues 2,000 sites would crawl 150 and look finished.
 */
async function drainCrawl(orgId: string, jobId?: string): Promise<number> {
  let total = 0;
  for (;;) {
    if (stopping) break;
    const r = await runCrawl({
      orgId, jobId,
      log: (m) => { lastProgress = Date.now(); log(`  crawl ${m}`); },
    });
    total += r.sitesCrawled;
    if (r.sitesCrawled > 0) {
      log(`  crawl batch — ${r.sitesCrawled} sites, ${r.emailsStored} addresses, `
        + `${r.mxDropped} failed MX`);
    }
    if (r.sitesCrawled === 0) break;
  }
  return total;
}

async function tick(): Promise<boolean> {
  await reap();

  const job = await claimJob();
  if (job) {
    log(`job ${job.id.slice(0, 8)} claimed — ${job.pending} town-trades pending`);
    await beat('sweeping', job.id, `${job.pending} town-trades`);

    const swept = await runSweep({
      orgId: job.org_id,
      jobId: job.id,
      templates: job.templates,
      maxPages: job.max_pages,
      log: (m) => { lastProgress = Date.now(); log(`  sweep ${m}`); },
    });
    log(`job ${job.id.slice(0, 8)} sweep done — ${swept.townTrades} town-trades, `
      + `${swept.queriesSpent} queries, ${swept.vendorsSaved} vendors, `
      + `${swept.crawlQueued} queued to crawl (${swept.stoppedBecause})`);

    // Crawl what this sweep just found, before looking for another job.
    // Addresses are the deliverable; vendors without them are half-finished.
    if (swept.crawlQueued > 0) {
      await beat('crawling', job.id, `${swept.crawlQueued} sites`);
      const sites = await drainCrawl(job.org_id, job.id);
      log(`job ${job.id.slice(0, 8)} crawl done — ${sites} sites`);
    }

    await settle(job.id);
    return true;
  }

  // Feeds, on the idle path only. News is never urgent enough to delay a
  // search someone is watching, and it cannot spend budget either way.
  if (Date.now() - lastNewsAt > NEWS_EVERY_MS) {
    lastNewsAt = Date.now();
    const news = await runNews({ log: (m) => log(`  news ${m}`) });
    if (news.feedsChecked > 0) {
      log(`news: ${news.feedsChecked} feeds, ${news.newArticles} new, `
        + `${news.notModified} unchanged, ${news.failures} failed`);
    }

    // One feed entry per POLL, not per article. Twelve headlines arriving at
    // once would bury every status change on the dashboard, and the feed's
    // job is "what happened here", not "here is the news".
    if (news.newArticles > 0) {
      try {
        await withOwner((c) => c.query(
          `select log_event(o.id, 'news', $1, null, null)
             from organisations o`,
          [`${news.newArticles} new market ${
              news.newArticles === 1 ? 'story' : 'stories'}`]));
      } catch (err) {
        log(`could not log news activity: ${(err as Error).message}`);
      }
    }
    // Once a day: prune old articles, and enforce the data-retention period.
    //
    // Retention is not optional housekeeping. The moment this system holds a
    // UK or EU contractor's address, keeping it past the stated period is a
    // compliance failure — and one nobody would notice, because nothing
    // visibly breaks.
    if (Date.now() - lastPruneAt > 24 * 3600_000) {
      lastPruneAt = Date.now();
      const pruned = await pruneNews(90);
      if (pruned > 0) log(`news: pruned ${pruned} articles older than 90 days`);

      const orgs = await withOwner((c) =>
        c.query<{ id: string }>('select id from organisations'));
      for (const o of orgs.rows) {
        const n = await withOwner((c) => c.query<{ n: number }>(
          'select enforce_retention($1) n', [o.id]));
        if (n.rows[0]!.n > 0) {
          log(`retention: deleted ${n.rows[0]!.n} addresses past their retention period`);
        }
      }
    }
  }

  // No job to run. Clear any crawl backlog — it costs nothing at Google and
  // is pure upside, so it should never sit waiting for someone to notice.
  const backlog = await pendingCrawlOrgs();
  for (const b of backlog) {
    if (stopping) break;
    log(`crawl backlog: ${b.n} sites for org ${b.org_id.slice(0, 8)}`);
    await beat('crawling', undefined, `backlog of ${b.n} sites`);
    const sites = await drainCrawl(b.org_id);
    log(`backlog crawl done — ${sites} sites`);
  }
  // Sites released from the harvest queue. Same deal as the backlog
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
      // osm batch pinged: systemd's watchdog expects to hear from us
      // periodically, and this loop can run for hours. Without a beat
      // per batch it SIGABRTs the worker — which it did seven times
      // on 28 Nov, every fourteen minutes, stranding whatever was in
      // flight each time.
      await beat('crawling', undefined,
                 `${r.sitesCrawled} read, ${r.withEmail} found`);
      log(`  osm batch — ${r.sitesCrawled} sites, ${r.withEmail} found, `
        + `${r.nothingFound} with none, ${r.failed} failed`);
    }
  }

  // The resolver tab's queue. A batch is 2,000 domains at about 200 a
  // second, so roughly ten seconds -- nowhere near the watchdog's
  // patience, which is why this needs no heartbeat of its own.
  const mxWaiting = await pendingMxCount();
  if (mxWaiting > 0) {
    log(`mx resolver: ${mxWaiting} domains waiting`);
    const r = await runMxBatch({ log: (m) => log(`  ${m}`) });
    log(`  mx batch — ${r.checked} checked, ${r.settled} settled, `
      + `${r.unanswered} no answer`);
  }

  return backlog.length > 0 || osm.length > 0 || mxWaiting > 0;
}

async function main(): Promise<void> {
  log(`worker starting (poll ${IDLE_MS}ms, `
    + `places key ${env.GOOGLE_PLACES_API_KEY ? 'present' : 'MISSING'})`);

  if (!env.GOOGLE_PLACES_API_KEY) {
    // Not fatal: the crawl half needs no key and is still worth running. But
    // say so loudly, because "searches do nothing" is otherwise a silent
    // failure that looks like a frontend bug.
    log('WARNING: no GOOGLE_PLACES_API_KEY — searches will fail, crawling still works');
  }

  // READY first, or systemd concludes startup failed and kills us after
  // TimeoutStartSec. Everything below is a no-op when not under systemd.
  sd.ready();
  startWatchdog();

  await beat('idle', undefined, 'started');
  startHeartbeat();

  while (!stopping) {
    let didWork = false;
    try {
      didWork = await tick();
    } catch (err) {
      // Never exit the loop. A transient database or DNS failure must not
      // leave a dead unit that nobody notices until the target is missed.
      log(`ERROR ${(err as Error).message}`);
      if ((err as Error).stack) log((err as Error).stack!.split('\n').slice(1, 4).join('\n'));
      await sleep(ERROR_BACKOFF_MS);
      continue;
    }
    if (!didWork && !stopping) {
      await beat('idle');
      await sleep(IDLE_MS);
    }
  }

  sd.stopping();
  await beat('stopping', undefined, 'shutting down');
  log('worker stopped');
  await closePools();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    // Do not hold the process open during shutdown.
    t.unref?.();
    if (stopping) { clearTimeout(t); resolve(); }
  });
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (stopping) process.exit(1);   // second signal: give up waiting
    log(`${sig} received — finishing the current town-trade, then stopping`);
    stopping = true;
  });
}

await main();

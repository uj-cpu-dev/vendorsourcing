import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { badRequest, notFound, conflict } from '../../lib/errors.js';

/**
 * Jobs, the dashboard, and the live progress stream.
 *
 * Starting a sweep from the API does NOT run it in the request. The worker
 * drains the queue; the request only creates the job. A search is minutes of
 * work and an HTTP request is not the right place for it — that was true on
 * Edge Functions and it is still true here.
 */
export default async function jobRoutes(app: FastifyInstance) {
  const auth  = { preHandler: (r: FastifyRequest) => app.authenticate(r) };
  const admin = { preHandler: (r: FastifyRequest) => app.requireAdmin(r) };

  /**
   * Is anything alive to do the work?
   *
   * A job at 0% and a job with no worker look identical in the UI, and the
   * difference used to be answerable only over SSH. Reads a row the worker
   * writes — NOT a systemd query, because an endpoint that can control
   * systemd is an endpoint that can escalate to root.
   */
  /**
   * Worker health.
   *
   * Note what this is NOT: it is not a ping to the worker process. The worker
   * writes a heartbeat row and this reads it, so this endpoint answers in one
   * indexed single-row lookup whatever the worker is doing. It was already
   * decoupled; what was wrong was the worker's beat cadence — see 033.
   *
   * `alive` and `stalled` are separate answers to separate questions.
   * Collapsing them is what produced a red "Helper stopped" banner over a
   * worker that was mid-crawl and perfectly healthy.
   */
  app.get('/api/worker', auth, async (req, reply) => {
    const r = await req.db(async (c) => {
      const w = await c.query('select * from worker_status');
      // Org-scoped, so it is the depth of THIS tenant's queue rather than the
      // machine's. Cheap: both are counts on indexed status columns.
      // Deliberately the SAME two expressions /api/usage uses. I wrote a
      // second definition of "sites to crawl" here first (vendors with a
      // website and no crawled_at) and it would have disagreed with the
      // dashboard by whatever the queue had not picked up yet. Two
      // definitions of one number is one too many — this project has already
      // paid for that lesson once, when the run size was computed in both SQL
      // and TypeScript.
      const q = await c.query<{ searches: number; sites: number }>(`
        select (select count(*)::int from town_trades
                 where org_id = current_org_id()
                   and status in ('pending','deferred'))          as searches,
               (select count(*)::int from crawl_queue cq
                  join vendors v on v.id = cq.vendor_id
                 where v.org_id = current_org_id()
                   and cq.status = 'pending')                     as sites`);
      return { w: w.rows[0], q: q.rows[0] };
    });

    const queue = { searches: r.q?.searches ?? 0, sites_to_crawl: r.q?.sites ?? 0 };

    if (!r.w) {
      return reply.send({
        alive: false, stalled: false, state: 'never_started',
        seconds_since_beat: null, seconds_since_progress: null,
        uptime_seconds: null, queue,
        hint: 'The worker has never run. On the box: '
            + 'sudo systemctl enable --now vendorsourcing-worker',
      });
    }

    const w = r.w as Record<string, unknown> & { alive: boolean; stalled: boolean };
    return reply.send({
      ...w,
      queue,
      hint: !w.alive
        ? 'The worker is not responding. Searches will be created but nothing '
        + 'will run them. On the box: sudo systemctl restart vendorsourcing-worker'
        : w.stalled
          ? 'The worker is answering but has not made progress for a few '
          + 'minutes. It usually clears itself; systemd restarts it if not.'
          : undefined,
    });
  });

  /** Searches with what each one produced. Backs the "from search" filter. */
  app.get('/api/searches', auth, async (req, reply) => {
    const f = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }).parse(req.query);
    const r = await req.db((c) => c.query(
      `select id, status, created_at, finished_at, templates, queries_spent,
              created_by_name, town_trades, completed, vendors, contactable, states
         from search_summary order by created_at desc limit $1`, [f.limit]));
    return reply.send(r.rows);
  });

  app.get('/api/jobs', auth, async (req, reply) => {
    const f = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(20),
    }).parse(req.query);
    const r = await req.db((c) => c.query(
      `select j.id, j.status, j.kind, j.templates, j.max_pages,
              j.queries_granted, j.queries_spent, j.emails_verified,
              j.sites_crawled, j.counts, j.rejections, j.error,
              j.created_at, j.started_at, j.finished_at,
              (select count(*)::int from job_town_trades x where x.job_id = j.id) as town_trades,
              -- 'done' specifically, NOT "anything but pending". Cancelling a
              -- job marks its untouched town-trades 'skipped', which made a
              -- cancelled job read 200/200 as though it had finished.
              (select count(*)::int from job_town_trades x
                where x.job_id = j.id and x.status = 'done')                      as completed,
              (select count(*)::int from job_town_trades x
                where x.job_id = j.id and x.status = 'skipped')                   as skipped,
              (select count(*)::int from job_town_trades x
                where x.job_id = j.id and x.status = 'pending')                   as remaining
         from search_jobs j order by j.created_at desc limit $1`, [f.limit]));
    return reply.send(r.rows);
  });

  app.get('/api/jobs/:id', auth, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid job id');
    const r = await req.db((c) => c.query(
      `select * from search_jobs where id = $1`, [id.data]));
    if (!r.rowCount) throw notFound('No such job');

    return reply.send(r.rows[0]);
  });

  /**
   * Every town-trade in a job, filterable. Separate from the job itself so a
   * 10,000-row job does not have to serialise its whole history to show a
   * status badge.
   */
  app.get('/api/jobs/:id/detail', auth, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid job id');

    const f = z.object({
      status: z.enum(['done', 'skipped', 'failed', 'pending', 'searching']).optional(),
      // "only the ones that found nothing" is the question people actually ask
      // of a finished search.
      outcome: z.enum(['any', 'productive', 'empty']).default('any'),
      state: z.string().length(2).optional(),
      trade: z.string().uuid().optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(req.query);

    const params: unknown[] = [id.data];
    const where = ['job_id = $1'];
    const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
    if (f.status) where.push(`status = ${p(f.status)}`);
    if (f.state)  where.push(`state_code = ${p(f.state.toUpperCase())}`);
    if (f.trade)  where.push(`trade_id = ${p(f.trade)}`);
    if (f.outcome === 'productive') where.push('qualified > 0');
    if (f.outcome === 'empty')      where.push(`qualified = 0 and status = 'done'`);

    const rows = await req.db((c) => c.query(
      `select * from job_detail where ${where.join(' and ')}
        order by qualified desc, finished_at desc nulls last
        limit ${f.limit} offset ${f.offset}`, params));
    const total = await req.db((c) => c.query<{ n: number }>(
      `select count(*)::int n from job_detail where ${where.join(' and ')}`, params));

    return reply.send({ rows: rows.rows, total: total.rows[0]?.n ?? 0 });
  });

  /**
   * Deepen: re-run a past job's towns with more phrasings. Only town-trades
   * left 'deferred' by a shallow pass are eligible, so nothing already
   * exhausted at 7 templates is bought twice.
   */
  app.post('/api/jobs/:id/deepen', admin, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid job id');
    const body = z.object({ templates: z.number().int().min(1).max(7).default(7) })
      .safeParse(req.body ?? {});
    if (!body.success) throw badRequest('Invalid options', body.error.issues);

    try {
      const r = await req.db((c) => c.query(
        'select * from api_deepen_job($1, $2)', [id.data, body.data.templates]));
      return reply.code(201).send(r.rows[0]);
    } catch (err) {
      const m = (err as Error).message;
      if (/budget exhausted/.test(m)) {
        throw conflict('Monthly query budget exhausted. It resets on the 1st.');
      }
      if (/no pending town-trades match/.test(m)) {
        throw conflict('Nothing left to deepen — every town in that search is exhausted.');
      }
      throw err;
    }
  });

  /**
   * Create a sweep. Reserves the budget immediately so two people clicking at
   * once cannot both spend it, then leaves the work to the worker.
   */
  const sweepOptions = z.object({
    limit: z.number().int().min(1).max(10_000).optional(),
    templates: z.number().int().min(1).max(7).optional(),
    max_pages: z.number().int().min(1).max(3).optional(),
    // Empty array and omitted both mean "no filter" — an empty multi-select
    // should search everything, not nothing.
    trades: z.array(z.string().uuid()).optional(),
    towns: z.array(z.string().uuid()).optional(),
    states: z.array(z.string().length(2)).optional(),
  });
  /** The estimator takes a typed location; the sweep takes resolved ids. */
  const estimateOptions = sweepOptions.extend({
    // trade_KEY here, not id. The unified form keys on the stable identifier
    // because the display label changes with the country, and a selection
    // keyed on a label silently empties itself when someone switches.
    trades: z.array(z.string().min(1).max(64)).optional(),
    location: z.string().max(200).optional(),
    radius: z.number().min(1).max(100).optional(),
    /** Contactable contractors wanted. 0 means "everything selected". */
    target_emails: z.number().int().min(0).max(100000).optional(),
  });

  const nz = (a?: string[]) => (a && a.length ? a : null);
  const nzUpper = (a?: string[]) =>
    (a && a.length ? a.map((s) => s.toUpperCase()) : null);

  /**
   * Price a search before anything is spent or written.
   *
   * Takes the whole New Search form — trades, a typed location, a radius —
   * and answers "what would this cost", including for a town we do not hold
   * yet. Resolving a location does NOT create it; that happens only when the
   * search actually starts.
   *
   * Also returns the money question. `monthly_query_budget` is what we are
   * willing to spend; `free_tier_queries` is where Google stops being free.
   * Raising the budget past the free tier has always been one number in
   * Settings — what was missing is anything saying the excess is billable.
   */
  app.post('/api/jobs/estimate', auth, async (req, reply) => {
    const body = estimateOptions.safeParse(req.body ?? {});
    if (!body.success) throw badRequest('Invalid options', body.error.issues);
    const f = body.data;

    const out = await req.db(async (c) => {
      const est = await c.query(
        'select * from api_estimate_search($1,$2,$3,$4,$5,$6,$7,$8)',
        [f.templates ?? null, f.max_pages ?? null,
         nz(f.trades), nzUpper(f.states), nz(f.towns),
         f.location?.trim() || null, f.radius ?? null,
         f.target_emails ?? 0]);

      const org = (await c.query<{ id: string }>('select current_org_id() id'))
        .rows[0]!.id;
      const n = async (key: string, dflt: number) => (await c.query<{ v: number }>(
        `select setting_int($1,$2,$3) v`, [org, key, dflt])).rows[0]!.v;

      const budget = await n('monthly_query_budget', 1000);
      const freeTier = await n('free_tier_queries', 1000);
      const used = (await c.query<{ v: number }>(
        `select coalesce(queries_used,0)::int v from api_usage
          where org_id=$1 and year_month = to_char(now(),'YYYY-MM')`, [org]))
        .rows[0]?.v ?? 0;

      const yieldRow = await c.query<{ emails_per_town_trade: string | null;
                                      searched: number }>(
        'select emails_per_town_trade, searched from measured_yield where org_id=$1',
        [org]);

      return {
        ...est.rows[0],
        budget: {
          used, budget, remaining: Math.max(0, budget - used),
          free_tier: freeTier,
          free_remaining: Math.max(0, freeTier - used),
        },
        // Nullable on purpose. Before anything has been searched there is no
        // measured rate, and a confident number derived from nothing is worse
        // than saying "not measured yet".
        yield_per_search: yieldRow.rows[0]?.emails_per_town_trade ?? null,
        yield_sample: yieldRow.rows[0]?.searched ?? 0,
        cost_per_query_usd: 0.035,
      };
    });

    return reply.send(out);
  });


  /**
   * Start sourcing. One call for what used to be two pages.
   *
   * Creates coverage for the typed location if we do not hold it, sizes the
   * run against the email target and the remaining budget, reserves exactly
   * that much, and starts the job — one transaction, so a failure anywhere
   * leaves no towns created and no budget reserved.
   *
   * The searches that do NOT fit the cap are deliberately left unqueued
   * rather than parked in the job. Queuing them would reserve this month's
   * budget for work we are not doing this month.
   */
  app.post('/api/jobs/search', admin, async (req, reply) => {
    const body = estimateOptions.safeParse(req.body ?? {});
    if (!body.success) throw badRequest('Invalid search options', body.error.issues);
    const f = body.data;

    try {
      const out = await req.db(async (c) => {
        const r = await c.query(
          'select * from api_start_search($1,$2,$3,$4,$5,$6)',
          [f.templates ?? null, f.max_pages ?? null, nz(f.trades),
           f.location?.trim() || null, f.radius ?? null, f.target_emails ?? 0]);
        return r.rows[0];
      });
      return reply.code(201).send(out);
    } catch (err) {
      // The three refusals a person can actually act on, told apart by
      // SQLSTATE rather than by matching on message text.
      const code = (err as { code?: string }).code;
      const message = (err as { message?: string }).message ?? 'Could not start';
      if (code === '22023') throw badRequest(message);   // location not found
      if (code === 'P0002') throw badRequest(message);   // nothing to search
      if (code === 'P0003') throw badRequest(message);   // budget exhausted
      throw err;
    }
  });

  app.post('/api/jobs/sweep', admin, async (req, reply) => {
    const body = sweepOptions.safeParse(req.body ?? {});
    if (!body.success) throw badRequest('Invalid sweep options', body.error.issues);

    try {
      const r = await req.db((c) => c.query(
        `select * from api_start_sweep($1, $2, $3, $4, $5, $6)`,
        [body.data.templates ?? null, body.data.limit ?? 10_000,
         body.data.max_pages ?? null, nz(body.data.trades), nz(body.data.towns),
         nzUpper(body.data.states)]));
      req.log.info({ jobId: r.rows[0]?.id }, 'sweep created');
      return reply.code(201).send(r.rows[0]);
    } catch (err) {
      const m = (err as Error).message;
      if (/budget exhausted/.test(m)) {
        throw conflict('Monthly query budget exhausted. It resets on the 1st.');
      }
      if (/no pending town-trades match/.test(m)) {
        throw conflict('Nothing pending matches that selection. Widen it, or add coverage first.');
      }
      if (/no pending/.test(m)) {
        throw conflict('No pending town-trades. Add coverage first.');
      }
      throw err;
    }
  });

  app.post('/api/jobs/:id/cancel', admin, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid job id');
    const r = await req.db((c) => c.query('select * from cancel_job($1)', [id.data]));
    return reply.send(r.rows[0]);
  });

  /**
   * Live progress over SSE.
   *
   * Polling the job row rather than LISTEN/NOTIFY: the worker writes counters
   * on every town-trade anyway, a 1-second poll of one indexed row is cheap,
   * and it survives the worker restarting mid-job. Simpler thing that works.
   */
  app.get('/api/jobs/:id/stream', auth, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid job id');

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    req.raw.on('close', () => { closed = true; });

    const send = (event: string, data: unknown) => {
      if (!closed) reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    let lastDone = -1;
    const deadline = Date.now() + 30 * 60_000;   // never stream forever

    while (!closed && Date.now() < deadline) {
      const r = await req.db((c) => c.query(
        `select j.id, j.status, j.queries_granted, j.queries_spent,
                j.emails_verified, j.sites_crawled, j.counts, j.error,
                (select count(*)::int from job_town_trades x
                  where x.job_id = j.id and x.status = 'done')      as done,
                (select count(*)::int from job_town_trades x
                  where x.job_id = j.id and x.status = 'skipped')   as skipped,
                (select count(*)::int from job_town_trades x
                  where x.job_id = j.id)                            as total
           from search_jobs j where j.id = $1`, [id.data]));

      const job = r.rows[0];
      if (!job) { send('error', { message: 'No such job' }); break; }

      if (job.done !== lastDone) {
        lastDone = job.done;
        // Only the town-trades finished since the last tick, so a long job
        // does not resend its whole history every second.
        const recent = await req.db((c) => c.query(
          `select t.city, t.state_code, tr.label as trade, x.qualified,
                  x.places_returned, x.queries_spent
             from job_town_trades x
             join town_trades tt on tt.id = x.town_trade_id
             join towns t  on t.id  = tt.town_id
             join trades tr on tr.id = tt.trade_id
            where x.job_id = $1 and x.status = 'done'
            order by x.finished_at desc limit 5`, [id.data]));
        send('progress', { ...job, recent: recent.rows });
      }

      if (['complete', 'failed', 'cancelled'].includes(job.status)) {
        send('done', job);
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!closed) reply.raw.end();
    return reply;
  });

  /**
   * The two dashboard charts, in one round trip.
   *
   * Together rather than separately because they are drawn side by side and
   * always fetched together — two requests would mean two loading states on
   * one row, which flickers.
   */
  app.get('/api/insights', auth, async (req, reply) => {
    const months = Math.min(24, Math.max(3,
      Number((req.query as { months?: string }).months) || 6));

    const out = await req.db(async (c) => {
      const [series, mix] = await Promise.all([
        c.query('select * from api_sourcing_series($1)', [months]),
        c.query('select * from api_trade_mix()'),
      ]);
      return { series: series.rows, trades: mix.rows };
    });
    return reply.send(out);
  });

  /** The deliverable dashboard: this month against the target. */
  app.get('/api/usage', auth, async (req, reply) => {
    const r = await req.db(async (c) => {
      const org = (await c.query<{ id: string }>('select current_org_id() id')).rows[0]!.id;
      const budget = (await c.query<{ n: number }>(
        `select setting_int($1,'monthly_query_budget',1000) n`, [org])).rows[0]!.n;
      const target = (await c.query<{ n: number }>(
        `select setting_int($1,'monthly_email_target',1000) n`, [org])).rows[0]!.n;
      const used = (await c.query<{ n: number }>(
        `select coalesce(queries_used,0)::int n from api_usage
          where org_id=$1 and year_month = to_char(now(),'YYYY-MM')`, [org])).rows[0]?.n ?? 0;

      // Two different numbers that both get called "emails", reported
      // separately because conflating them makes the deliverable ambiguous:
      //   companies  - contractors we can now write to (one email each)
      //   addresses  - individual verified addresses; a firm publishing
      //                sales@ and info@ counts twice
      // The HIGH-only switch has to reach the KPI, or the dashboard says 200
      // while the list it links to shows 67. A headline that disagrees with
      // the page behind it is worse than either number alone.
      const highOnly = (await c.query<{ n: number }>(
        `select setting_int($1,'high_confidence_only',0) n`, [org])).rows[0]!.n === 1;

      const emails = (await c.query<{ companies: number; addresses: number }>(
        `select count(distinct ve.vendor_id)::int as companies,
                count(*)::int                     as addresses
           from vendor_emails ve join vendors v on v.id = ve.vendor_id
          where v.org_id = $1 and ve.mx_valid
            and to_char(ve.verified_at,'YYYY-MM') = to_char(now(),'YYYY-MM')
            and ($2 = false or ve.confidence = 'HIGH')`,
        [org, highOnly])).rows[0]!;

      const queue = (await c.query<{ pending: number; crawl: number }>(
        `select (select count(*)::int from town_trades
                  where org_id=$1 and status in ('pending','deferred')) as pending,
                (select count(*)::int from crawl_queue q
                   join vendors v on v.id=q.vendor_id
                  where v.org_id=$1 and q.status='pending')             as crawl`,
        [org])).rows[0]!;

      const day = new Date().getUTCDate();
      const daysInMonth = new Date(Date.UTC(new Date().getUTCFullYear(),
        new Date().getUTCMonth() + 1, 0)).getUTCDate();

      return {
        month: new Date().toISOString().slice(0, 7),
        queries: { used, budget, remaining: budget - used },
        emails: {
          // The mandate is 1,000 contactable contractors, so `companies` is
          // the number the target is measured against.
          companies: emails.companies,
          addresses: emails.addresses,
          target,
          // Straight-line projection. Honest about being one: work done on the
          // 28th makes this look terrible on the 3rd.
          projected_month_end:
            day > 0 ? Math.round((emails.companies / day) * daysInMonth) : 0,
        },
        queue: { town_trades_pending: queue.pending, sites_to_crawl: queue.crawl },
        high_confidence_only: highOnly,
      };
    });
    return reply.send(r);
  });
}

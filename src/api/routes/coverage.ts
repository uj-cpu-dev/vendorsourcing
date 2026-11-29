import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { badRequest, conflict } from '../../lib/errors.js';

/**
 * Coverage — "you type it, the system does the rest".
 *
 * Paste ZIPs or "City, ST", one per line. Anything that will not resolve is
 * returned WITH THE LINE that failed, rather than silently dropped: a paste of
 * 200 towns where three are typos should tell you which three.
 */
export default async function coverageRoutes(app: FastifyInstance) {
  const auth  = { preHandler: (r: FastifyRequest) => app.authenticate(r) };
  const admin = { preHandler: (r: FastifyRequest) => app.requireAdmin(r) };

  const parseLines = (raw: string) =>
    raw.split(/[\n;]+/).map((s) => s.trim()).filter(Boolean).slice(0, 500);

  /** Preview: resolves every line and prices the whole batch. Spends nothing. */
  app.post('/api/coverage/estimate', auth, async (req, reply) => {
    const body = z.object({
      input: z.string().min(1).max(20_000),
      radius: z.number().min(1).max(100).optional(),
    }).safeParse(req.body);
    if (!body.success) throw badRequest('Provide input text', body.error.issues);

    const lines = parseLines(body.data.input);
    const out = await req.db(async (c) => {
      const org = (await c.query<{ id: string }>('select current_org_id() id')).rows[0]!.id;
      const resolved: unknown[] = [];
      const unresolved: string[] = [];
      let towns = 0, townTrades = 0, queries = 0, cost = 0;

      for (const line of lines) {
        // api_* wrapper: derives the org from the session rather than taking
        // it as a parameter, so a caller cannot price another tenant's gaps.
        const est = await c.query(
          'select * from api_estimate_coverage($1, $2)',
          [line, body.data.radius ?? null]);
        if (!est.rowCount) { unresolved.push(line); continue; }
        const e = est.rows[0]!;
        resolved.push({ input: line, ...e });
        towns += e.new_towns; townTrades += e.new_town_trades;
        queries += e.queries;  cost += Number(e.cost_if_rushed);
      }

      const used = await c.query<{ n: number }>(
        `select coalesce(queries_used,0)::int n from api_usage
          where org_id = $1 and year_month = to_char(now(),'YYYY-MM')`, [org]);
      const budget = await c.query<{ n: number }>(
        `select setting_int($1,'monthly_query_budget',1000) n`, [org]);

      return {
        resolved, unresolved,
        totals: {
          new_towns: towns, new_town_trades: townTrades, queries,
          cost_if_rushed: Number(cost.toFixed(2)),
          months_of_free_budget: Number((queries / Math.max(1, budget.rows[0]!.n)).toFixed(1)),
          budget_remaining_this_month: budget.rows[0]!.n - (used.rows[0]?.n ?? 0),
        },
      };
    });
    return reply.send(out);
  });

  /** Commit. Idempotent — re-adding a town does nothing. */
  app.post('/api/coverage', admin, async (req, reply) => {
    const body = z.object({
      input: z.string().min(1).max(20_000),
      radius: z.number().min(1).max(100).optional(),
    }).safeParse(req.body);
    if (!body.success) throw badRequest('Provide input text', body.error.issues);

    const out = await req.db(async (c) => {
      const org = (await c.query<{ id: string }>('select current_org_id() id')).rows[0]!.id;
      const added: { input: string; towns: number }[] = [];
      const failed: string[] = [];
      for (const line of parseLines(body.data.input)) {
        try {
          const r = await c.query<{ n: number }>(
            'select api_add_coverage($1,$2) as n',
            [line, body.data.radius ?? null]);
          added.push({ input: line, towns: r.rows[0]!.n });
        } catch (err) {
          if (/could not resolve/.test((err as Error).message)) failed.push(line);
          else throw err;
        }
      }
      const q = await c.query<{ n: number }>(
        `select count(*)::int n from town_trades
          where org_id = $1 and status in ('pending','deferred')`, [org]);
      return { added, unresolved: failed, pending_town_trades: q.rows[0]!.n };
    });
    return reply.send(out);
  });

  app.get('/api/towns', auth, async (req, reply) => {
    const f = z.object({
      state: z.string().min(1).max(64).optional(),
      q: z.string().trim().max(80).optional(),
      // "which markets have I not touched yet" is the question that decides
      // where the next search goes.
      progress: z.enum(['any', 'untouched', 'partial', 'complete', 'skipped']).default('any'),
      sort: z.enum(['priority', 'name', 'population', 'vendors']).default('priority'),
      limit: z.coerce.number().int().min(1).max(500).default(100),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(req.query);

    const SORTS = {
      priority:   't.priority desc',
      name:       't.city asc',
      population: 't.population desc nulls last',
      vendors:    'vendors desc',
    } as const;

    const params: unknown[] = [];
    const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const where: string[] = [];
    if (f.state) where.push(`t.state_code = ${p(f.state)}`);
    if (f.q)     where.push(`t.city ilike '%'||${p(f.q)}||'%'`);

    // Applied after grouping, because they are statements about the town's
    // town-trades rather than about the town row.
    const having = {
      any: '',
      untouched: `having count(tt.id) filter (where tt.status='done') = 0
                     and count(tt.id) filter (where tt.status='skipped') = 0`,
      partial:   `having count(tt.id) filter (where tt.status='done') > 0
                     and count(tt.id) filter (where tt.status='done') < count(tt.id)`,
      complete:  `having count(tt.id) filter (where tt.status='done') = count(tt.id)`,
      skipped:   `having count(tt.id) filter (where tt.status='skipped') > 0`,
    }[f.progress];

    const sql = `
      select t.id, t.city, t.state_code, t.allowed_states, t.population,
             t.property_count, t.priority, t.zip_count,
             count(tt.id)::int                                       as town_trades,
             count(tt.id) filter (where tt.status='pending')::int     as pending,
             count(tt.id) filter (where tt.status='deferred')::int    as deferred,
             count(tt.id) filter (where tt.status='done')::int        as done,
             count(tt.id) filter (where tt.status='skipped')::int     as skipped,
             coalesce(sum(tt.qualified_found),0)::int                 as vendors,
             coalesce(sum(tt.queries_spent),0)::int                   as queries_spent
        from towns t left join town_trades tt on tt.town_id = t.id
       ${where.length ? 'where ' + where.join(' and ') : ''}
       group by t.id ${having}`;

    const rows = await req.db((c) => c.query(
      `${sql} order by ${SORTS[f.sort]} limit ${f.limit} offset ${f.offset}`, params));
    const total = await req.db((c) => c.query<{ n: number }>(
      `select count(*)::int n from (${sql}) s`, params));

    return reply.send({ rows: rows.rows, total: total.rows[0]?.n ?? 0 });
  });

  /** The 20 trades behind one town, so a market can be inspected. */
  app.get('/api/towns/:id/trades', auth, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid town id');
    const r = await req.db((c) => c.query(
      `select tr.id as trade_id, tr.label, tt.status, tt.templates_used,
              tt.queries_spent, tt.qualified_found, tt.last_searched_at, tt.error,
              (select count(*)::int from vendors v
                where v.town_id = tt.town_id and v.trade_id = tr.id
                  and v.qualified)                                as vendors,
              (select count(distinct ve.vendor_id)::int
                 from vendor_emails ve join vendors v on v.id = ve.vendor_id
                where v.town_id = tt.town_id and v.trade_id = tr.id
                  and ve.mx_valid)                                as contactable
         from town_trades tt join trades tr on tr.id = tt.trade_id
        where tt.town_id = $1
        order by tt.qualified_found desc, tr.sort_order`, [id.data]));
    return reply.send(r.rows);
  });

  /**
   * Pause or resume a town. Deliberately NOT a delete — removing a town would
   * orphan the vendors found there and destroy the record of queries already
   * paid for. This is what people mean when they say "remove", and it is
   * reversible.
   */
  app.patch('/api/towns/:id', admin, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid town id');
    const body = z.object({ active: z.boolean() }).safeParse(req.body);
    if (!body.success) throw badRequest('Send { active: true | false }');

    const r = await req.db((c) => c.query<{ n: number }>(
      'select api_set_town_active($1,$2) n', [id.data, body.data.active]));
    return reply.send({
      changed: r.rows[0]!.n,
      active: body.data.active,
      note: body.data.active
        ? 'Back in the queue.'
        : 'Paused. Vendors already found there are untouched and still exportable.',
    });
  });

  /** Only for a town that cost nothing — a typo'd ZIP, or too wide a radius. */
  app.delete('/api/towns/:id', admin, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid town id');
    try {
      await req.db((c) => c.query('select api_delete_town($1)', [id.data]));
      return reply.code(204).send();
    } catch (err) {
      const m = (err as Error).message;
      if (/Skip it instead/.test(m)) throw conflict(m);
      throw err;
    }
  });

  /** Every state with postal data, and how much of it we already cover. */
  app.get('/api/states', auth, async (req, reply) => {
    const r = await req.db((c) => c.query(
      `select state_code, towns_available, towns_covered, population
         from state_catalog order by state_code`));
    return reply.send(r.rows);
  });

  /**
   * Add a whole state, capped to its N biggest markets.
   *
   * Uncapped, Texas is ~1,700 towns — 68,000 queries, or 68 months of the
   * free tier, most of it on hamlets. The cap is what makes "cover this
   * state" a decision rather than a commitment.
   */
  app.post('/api/coverage/state', admin, async (req, reply) => {
    const body = z.object({
      state: z.string().min(1).max(64),
      top_n: z.number().int().min(1).max(2000).default(25),
      dry_run: z.boolean().default(false),
    }).safeParse(req.body);
    if (!body.success) throw badRequest('Provide { state, top_n }', body.error.issues);

    const st = body.data.state.toUpperCase();
    const est = await req.db((c) => c.query(
      'select * from api_estimate_state_coverage($1,$2)', [st, body.data.top_n]));
    const estimate = est.rows[0] ?? { new_towns: 0, new_town_trades: 0, queries: 0 };

    if (body.data.dry_run) return reply.send({ state: st, ...estimate });

    const r = await req.db((c) => c.query<{ n: number }>(
      'select api_add_state_coverage($1,$2) n', [st, body.data.top_n]));
    return reply.send({ state: st, added: r.rows[0]!.n, ...estimate });
  });

  /** What our own data says a search is worth. Nulls until something has run. */
  app.get('/api/yield', auth, async (req, reply) => {
    const r = await req.db((c) => c.query('select * from measured_yield'));
    return reply.send(r.rows[0] ?? null);
  });

  app.get('/api/coverage/by-state', auth, async (req, reply) => {
    const r = await req.db((c) => c.query(
      `select state_code, towns, town_trades, searched, vendors,
              companies_with_email, addresses, queries_spent
         from coverage_by_state order by town_trades desc`));
    return reply.send(r.rows);
  });
}

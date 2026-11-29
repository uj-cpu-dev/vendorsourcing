import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { badRequest, notFound } from '../../lib/errors.js';

/**
 * The vendor table — the screen people actually live in.
 *
 * Built for six figures of rows from the start: keyset-friendly ordering,
 * a hard page cap, and every filter backed by an index. A LIMIT/OFFSET table
 * that works on 83 rows and dies on 300,000 is not worth writing twice.
 */

const SORTS = {
  rank:     'best_email_rank desc nulls last, reviews desc',
  reviews:  'reviews desc nulls last',
  rating:   'rating desc nulls last, reviews desc',
  name:     'name asc',
  recent:   'created_at desc',
} as const;

const listQuery = z.object({
  q: z.string().trim().max(120).optional(),
  trade: z.string().uuid().optional(),
  /** Contractors first found by one particular search. */
  job: z.string().uuid().optional(),
  town: z.string().uuid().optional(),
  state: z.string().length(2).optional(),
  status: z.enum(['not_contacted','emailed','replied','meeting',
            'bid_received','hired','declined']).optional(),
  has_email: z.enum(['yes','no']).optional(),
  confidence: z.enum(['HIGH','MEDIUM','LOW']).optional(),
  min_rating: z.coerce.number().min(0).max(5).optional(),
  min_reviews: z.coerce.number().int().min(0).optional(),
  // `all` includes vendors below the current thresholds — the rows migration
  // 014 keeps. Default is the qualified set, so the table looks unchanged.
  include: z.enum(['qualified','all','rejected']).default('qualified'),
  dedupe: z.coerce.boolean().default(true),
  sort: z.enum(Object.keys(SORTS) as [keyof typeof SORTS]).default('rank'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

/** v3 L492 service_area: parts[-3] + first token of parts[-2]. */
function serviceArea(address: string | null): string {
  if (!address) return '';
  const parts = address.split(',').map((p) => p.trim());
  if (parts.length >= 3) {
    const bits = (parts[parts.length - 2] ?? '').split(/\s+/);
    return `${parts[parts.length - 3]}, ${bits[0] ?? ''}`.replace(/(^[,\s]+|[,\s]+$)/g, '');
  }
  return address;
}

/** The CLI writes display strings; the database stores an enum. */
const STATUS_LABEL: Record<string, string> = {
  not_contacted: 'Not contacted', emailed: 'Emailed', replied: 'Replied',
  bid_received: 'Bid received', declined: 'Declined',
};

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export default async function vendorRoutes(app: FastifyInstance) {
  const auth = { preHandler: (r: FastifyRequest) => app.authenticate(r) };

  /**
   * Build a WHERE clause and its parameters together, so an index can never
   * drift from a value. p() pushes once and returns the placeholder, which
   * means a filter used twice (like the search term) is still one parameter.
   */
  /** One read per request, cached nowhere: it is an indexed single-row
   *  lookup and a stale toggle is worse than a query. */
  const highOnlyFor = async (req: FastifyRequest) => (await req.db((c) => c.query<{ n: number }>(
    `select setting_int(current_org_id(),'high_confidence_only',0) n`))).rows[0]!.n === 1;

  function buildWhere(f: z.infer<typeof listQuery>, params: unknown[],
                      highOnly = false): string {
    const w: string[] = [];
    const p = (val: unknown) => { params.push(val); return `$${params.length}`; };

    if (f.include === 'qualified') w.push('qualified');
    else if (f.include === 'rejected') w.push('not qualified');
    if (f.dedupe) w.push('domain_rank = 1');

    if (f.q) {
      const i = p(f.q);
      w.push(`(name ilike '%'||${i}||'%' or domain ilike '%'||${i}||'%')`);
    }
    if (f.trade)  w.push(`trade_id = ${p(f.trade)}`);
    if (f.job)    w.push(`first_seen_job_id = ${p(f.job)}`);
    if (f.town)   w.push(`town_id  = ${p(f.town)}`);
    if (f.state)  w.push(`state    = ${p(f.state.toUpperCase())}`);
    if (f.status) w.push(`coalesce(outreach_status,'not_contacted') = ${p(f.status)}`);
    if (f.confidence) w.push(`best_email_confidence = ${p(f.confidence)}`);
    // The org-wide HIGH-only switch. Applied AFTER the user's own confidence
    // filter and only when they have not set one, so an explicit "show me
    // MEDIUM" from the filter bar still works — the switch decides the
    // default view, it does not lock the data away.
    //
    // `best_email is null` rows are untouched: a contractor whose site has
    // not been read yet has no confidence to judge, and hiding them would
    // silently shrink the crawl backlog people use to see progress.
    if (highOnly && !f.confidence) {
      w.push(`(best_email is null or best_email_confidence = 'HIGH')`);
    }
    if (f.min_rating  !== undefined) w.push(`rating  >= ${p(f.min_rating)}`);
    if (f.min_reviews !== undefined) w.push(`reviews >= ${p(f.min_reviews)}`);
    if (f.has_email === 'yes') w.push('best_email is not null');
    if (f.has_email === 'no')  w.push('best_email is null');

    return w.length ? 'where ' + w.join(' and ') : '';
  }

  app.get('/api/vendors', auth, async (req, reply) => {
    const parsed = listQuery.safeParse(req.query);
    if (!parsed.success) throw badRequest('Invalid filter', parsed.error.issues);
    const f = parsed.data;

    const params: unknown[] = [];
    const where = buildWhere(f, params, await highOnlyFor(req));

    const rows = await req.db((c) => c.query(
      `select id, name, trade_label, trade_key, town_city, town_state, state, city, phone, website,
              domain, rating, reviews, qualified, reject_reason, address,
              best_email, best_email_rank, best_email_confidence, best_email_kind,
              best_email_source, outreach_status, date_contacted, bid_amount, notes,
              created_at
         from vendors_all ${where}
        order by ${SORTS[f.sort]}, id
        limit ${f.limit} offset ${f.offset}`, params));

    const total = await req.db((c) => c.query<{ n: number }>(
      `select count(*)::int n from vendors_all ${where}`, params));

    return reply.send({
      rows: rows.rows,
      total: total.rows[0]?.n ?? 0,
      limit: f.limit, offset: f.offset,
    });
  });

  /** Inline editing: status, bid, notes. Creates the outreach row on demand. */
  app.patch('/api/vendors/:id/outreach', auth, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid vendor id');

    const body = z.object({
      status: z.enum(['not_contacted','emailed','replied','meeting',
            'bid_received','hired','declined']).optional(),
      date_contacted: z.string().date().nullable().optional(),
      bid_amount: z.number().nonnegative().nullable().optional(),
      notes: z.string().max(4000).nullable().optional(),
    }).safeParse(req.body);
    if (!body.success) throw badRequest('Invalid outreach update', body.error.issues);

    const r = await req.db(async (c) => {
      const v = await c.query('select org_id from vendors where id = $1', [id.data]);
      if (!v.rowCount) return null;   // RLS already scoped it; absent means not yours
      return c.query(
        `insert into outreach (vendor_id, org_id, status, date_contacted, bid_amount,
                               notes, updated_by)
         values ($1, $2, coalesce($3,'not_contacted'), $4, $5, $6, $7)
         on conflict (vendor_id) do update set
           status         = coalesce($3, outreach.status),
           date_contacted = coalesce($4, outreach.date_contacted),
           bid_amount     = coalesce($5, outreach.bid_amount),
           notes          = coalesce($6, outreach.notes),
           updated_by     = $7
         returning *`,
        [id.data, v.rows[0].org_id, body.data.status ?? null,
         body.data.date_contacted ?? null, body.data.bid_amount ?? null,
         body.data.notes ?? null, req.user!.sub]);
    });
    if (!r) throw notFound('No such vendor');
    return reply.send(r.rows[0]);
  });

  /**
   * CSV export. Column order is fixed to match the existing tracker so that
   * File > Import > Append to current sheet lines up. `# Reviews` keeps the
   * CLI's header, and Status exports the CLI's display strings.
   */
  app.get('/api/vendors/export.csv', auth, async (req, reply) => {
    const parsed = listQuery.safeParse({ ...(req.query as object), limit: 200, offset: 0 });
    if (!parsed.success) throw badRequest('Invalid filter', parsed.error.issues);
    const f = { ...parsed.data, limit: 200 as const };

    const params: unknown[] = [];
    const where = buildWhere(f, params, await highOnlyFor(req));

    const HEADER = ['Company Name','Contact Name','Phone','Email','Source',
      'Google Rating','# Reviews','Service Area','Date Emailed','Status',
      'Bid Amount','Notes'];

    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition',
      `attachment; filename="vendors_${new Date().toISOString().slice(0,10)}.csv"`);

    // Streamed in pages: a national export is hundreds of thousands of rows
    // and must not be assembled in memory.
    const chunks: string[] = [HEADER.join(',')];
    let offset = 0;
    for (;;) {
      const page = await req.db((c) => c.query(
        `select name, phone, address, rating, reviews, best_email, found_in_town,
                outreach_status, date_contacted, bid_amount, notes
           from vendors_all ${where}
          order by best_email_rank desc nulls last, reviews desc, id
          limit 1000 offset ${offset}`, params));
      if (!page.rowCount) break;
      for (const v of page.rows) {
        chunks.push([
          v.name, '', v.phone ?? '', v.best_email ?? '',
          v.found_in_town ? `Places API (${v.found_in_town})` : 'Places API',
          v.rating ?? '', v.reviews ?? 0, serviceArea(v.address),
          v.date_contacted ? String(v.date_contacted).slice(0,10) : '',
          STATUS_LABEL[v.outreach_status ?? 'not_contacted'],
          v.bid_amount ?? '', v.notes ?? '',
        ].map(csvCell).join(','));
      }
      if ((page.rowCount ?? 0) < 1000) break;
      offset += 1000;
    }
    return reply.send(chunks.join('\n') + '\n');
  });

  /**
   * Mark a whole selection at once.
   *
   * You send forty emails in one sitting; marking them one dropdown at a time
   * is how a tracker stops being kept up to date. RLS still applies per row,
   * so a state-scoped rep cannot reach outside their states in a bulk call.
   */
  app.post('/api/vendors/outreach/bulk', auth, async (req, reply) => {
    const body = z.object({
      vendor_ids: z.array(z.string().uuid()).min(1).max(1000),
      status: z.enum(['not_contacted','emailed','replied','meeting',
            'bid_received','hired','declined']),
      date_contacted: z.string().date().optional(),
    }).safeParse(req.body);
    if (!body.success) throw badRequest('Invalid bulk update', body.error.issues);

    const r = await req.db((c) => c.query<{ n: number }>(
      'select api_bulk_outreach($1,$2,$3) n',
      [body.data.vendor_ids, body.data.status, body.data.date_contacted ?? null]));
    req.log.info({ n: r.rows[0]!.n, status: body.data.status }, 'bulk outreach');
    return reply.send({ updated: r.rows[0]!.n });
  });

  /**
   * One contractor, in full, for the detail drawer.
   *
   * Separate from the list endpoint on purpose. The list is paged and carries
   * 24 columns for 50 rows; adding history and activity to it would multiply
   * the payload for data that is only ever read one row at a time.
   */
  app.get('/api/vendors/:id', auth, async (req, reply) => {
    const p = z.object({ id: z.string().uuid() }).safeParse(req.params);
    if (!p.success) throw badRequest('Invalid vendor id');

    const out = await req.db(async (c) => {
      const v = await c.query(
        `select id, name, trade_label, trade_key, town_city, town_state, state, city,
                phone, website, domain, rating, reviews, qualified, reject_reason,
                address, best_email, best_email_rank, best_email_confidence,
                best_email_kind, best_email_source, outreach_status,
                date_contacted, bid_amount, notes, created_at
           from vendors_all where id = $1`, [p.data.id]);
      // RLS on vendors_all does the org scoping. A row that is not ours simply
      // is not returned, so a 404 here is also the authorisation answer.
      if (v.rows.length === 0) return null;

      // Every address we hold for them, not just the best one. The drawer is
      // where you go when the first address bounced.
      const emails = await c.query(
        `select address, kind, confidence, source_url, mx_valid, rank_score
           from vendor_emails where vendor_id = $1
          order by mx_valid desc nulls last, rank_score desc, address`,
        [p.data.id]);

      const activity = await c.query(
        'select * from api_vendor_activity($1)', [p.data.id]);

      return { ...v.rows[0], emails: emails.rows, activity: activity.rows };
    });

    if (!out) return reply.code(404).send({
      error: { code: 'not_found', message: 'No such contractor.' } });
    return reply.send(out);
  });

  /**
   * Column counts for the board.
   *
   * Computed over the whole org rather than the current page, so an empty
   * column means nobody is at that stage — not that nobody on page one is.
   */
  app.get('/api/vendors/board', auth, async (req, reply) => {
    const r = await req.db((c) => c.query('select * from api_board_counts()'));
    return reply.send(r.rows);
  });

  /**
   * What the HIGH-only switch would cost, before anyone flips it.
   *
   * Exists because the decision was being made on an intuition ("less is
   * more") against numbers nobody had looked up. On the real data the answer
   * was 200 contactable down to 67 — which is not trimming noise, it is
   * removing two thirds of the deliverable. A switch with an irreversible
   * blast radius should show its blast radius on the same screen.
   *
   * Counted per COMPANY, not per address, because the monthly target is
   * measured in contractors we can write to.
   */
  app.get('/api/vendors/confidence-mix', auth, async (req, reply) => {
    const r = await req.db((c) => c.query(`
      select coalesce(best_email_confidence,'NONE') as confidence,
             count(*)::int                          as companies
        from vendors_all
       where domain_rank = 1 and qualified and best_email is not null
       group by 1`));

    const by = Object.fromEntries(
      r.rows.map((x) => [x.confidence as string, x.companies as number]));
    const high = by['HIGH'] ?? 0;
    const all = (by['HIGH'] ?? 0) + (by['MEDIUM'] ?? 0) + (by['LOW'] ?? 0);

    return reply.send({
      high, medium: by['MEDIUM'] ?? 0, low: by['LOW'] ?? 0, all,
      // The sentence an exec needs, computed rather than written, so it
      // cannot drift from the numbers beside it.
      kept_pct: all > 0 ? Math.round((high / all) * 100) : 0,
      would_lose: all - high,
    });
  });

  /** "What would a lower bar give me?" — answerable without spending. */
  app.get('/api/vendors/threshold-preview', auth, async (req, reply) => {
    const r = await req.db((c) => c.query(
      `select min_reviews, vendors_at_bar, crawlable
         from threshold_preview order by min_reviews`));
    return reply.send(r.rows);
  });
}

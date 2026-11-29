import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withUser } from '../../lib/db.js';

/**
 * The harvest queue's own endpoints.
 *
 *   POST /api/osm/upload   stage rows from a harvest CSV
 *   GET  /api/osm/status   how many waiting, ready, done, found
 *   POST /api/osm/run      release N waiting rows for the worker to take
 *   POST /api/osm/clear    drop everything not yet visited
 *   GET  /api/osm/results  what the crawl found
 *
 * None of this reads or writes vendors. The queue is its own thing: Google
 * Places fills Contractors, reading websites fills this. Keeping the two
 * apart is the only way to tell later what the paid API actually bought.
 *
 * UPLOAD IS CHUNKED, AND THAT IS NOT AN OPTIMISATION.
 *
 * Germany's crawl-queue.csv is about 30MB. Fastify's bodyLimit is 1MB, and
 * raising it would mean the API holding the whole file as a string on a 2GB
 * box. The browser parses it and posts in batches instead.
 *
 * WHICH MAKES ONE BAD ROW EXPENSIVE.
 *
 * A chunk is 2,000 rows in one statement. Anything that rejects the row
 * rejects all 2,000 with it, and that is exactly what happened on the first
 * real run: the upload died at 128,000 rows of Germany because a field was
 * longer than a cap I had written as `.max(60)`. Those caps existed to stop
 * someone posting a megabyte into a column, not to express anything true
 * about the data — a phone tag with three numbers in it is perfectly
 * ordinary OSM. So every field is now clipped rather than refused.
 */

/** Clip to a sane width instead of rejecting. Absent becomes ''. */
const clip = (n: number) =>
  z.union([z.string(), z.null(), z.undefined()])
    .transform((s) => (s ?? '').trim().slice(0, n));

const uploadBody = z.object({
  rows: z.array(z.object({
    osm_id:  clip(64),
    name:    clip(300),
    website: clip(500),
    city:    clip(200),
    phone:   clip(60),
    country: clip(64),
  })).max(5_000),
  country: clip(64).optional(),
});

const runBody = z.object({
  n: z.coerce.number().int().min(1).max(50_000),
});

const resultsQuery = z.object({
  q:      z.string().trim().max(200).optional(),
  only:   z.enum(['found', 'empty', 'failed', 'all']).default('found'),
  // 20,000 is the ceiling so the CSV can be built from one request. Above
  // that the browser is the wrong place to assemble it anyway.
  limit:  z.coerce.number().int().min(1).max(20_000).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

/** Scheme, path, www and any port removed. */
function hostOf(website: string): string | null {
  const h = website
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./i, '')
    .replace(/:[0-9]+$/, '')
    .toLowerCase()
    .trim();
  return h || null;
}

export default async function osmRoutes(app: FastifyInstance): Promise<void> {
  const auth = { preHandler: (r: FastifyRequest) => app.authenticate(r) };

  /* ---------------------------------------------------------------------- */
  app.post('/api/osm/upload', auth, async (req, reply: FastifyReply) => {
    // safeParse, not parse. A thrown ZodError with nothing mapping it to a
    // status becomes "Internal server error", which is what sent me to the
    // journal instead of to the answer. If a chunk is ever rejected again,
    // the reply says which field and why.
    const parsed = uploadBody.safeParse(req.body);
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      return reply.code(400).send({
        error: 'bad_upload',
        message: `Upload rejected at ${i?.path.join('.') || 'body'}: ${i?.message}`,
      });
    }
    const body = parsed.data;

    // Drop anything we could not visit even if we wanted to, before the
    // database sees it. A row with no usable host is not a smaller job, it
    // is not a job.
    const clean = body.rows
      .map((r) => ({
        osm_id:  r.osm_id,
        name:    r.name || null,
        website: r.website,
        host:    hostOf(r.website),
        city:    r.city || null,
        phone:   r.phone || null,
        country: r.country || body.country || null,
      }))
      .filter((r) => r.osm_id && r.website && r.host);

    // Collapse repeats WITHIN this chunk, last one wins.
    //
    // Postgres refuses ON CONFLICT DO UPDATE when one statement touches the
    // same key twice — "cannot affect row a second time" — so a file listing
    // one osm_id twice inside a single batch would 500 the whole batch.
    // Repeats across chunks are fine; those are separate statements.
    const byId = new Map<string, typeof clean[number]>();
    for (const r of clean) byId.set(r.osm_id, r);
    const rows = [...byId.values()];

    if (rows.length === 0) {
      return { inserted: 0, updated: 0, skipped: body.rows.length };
    }

    return withUser(req.user!.sub, async (c) => {
      /**
       * org_id comes from current_org_id() in the statement itself rather
       * than being fetched first. The policy's `with check` enforces the
       * same thing, so a separate lookup would only be a second place to
       * get it wrong.
       *
       * ON CONFLICT DO UPDATE refreshes details, but `where status =
       * 'waiting'` means it never resets a row already visited. Re-uploading
       * the same file is therefore safe: it fills the gap rather than
       * sending everything round again.
       */
      const r = await c.query<{ is_new: boolean }>(
        `insert into osm_queue (org_id, osm_id, name, website, host, city, phone, country)
         select current_org_id(), u.osm_id, u.name, u.website, u.host,
                u.city, u.phone, u.country
           from unnest($1::text[], $2::text[], $3::text[], $4::text[],
                       $5::text[], $6::text[], $7::text[])
             as u(osm_id, name, website, host, city, phone, country)
         on conflict (org_id, osm_id) do update
            set name    = coalesce(excluded.name, osm_queue.name),
                website = excluded.website,
                host    = excluded.host,
                city    = coalesce(excluded.city, osm_queue.city),
                phone   = coalesce(excluded.phone, osm_queue.phone)
          where osm_queue.status = 'waiting'
         returning (xmax = 0) as is_new`,
        [rows.map((x) => x.osm_id), rows.map((x) => x.name),
         rows.map((x) => x.website), rows.map((x) => x.host),
         rows.map((x) => x.city), rows.map((x) => x.phone),
         rows.map((x) => x.country)]);

      const inserted = r.rows.filter((x) => x.is_new).length;
      return {
        inserted,
        updated: r.rows.length - inserted,
        skipped: body.rows.length - rows.length,
      };
    });
  });

  /* ---------------------------------------------------------------------- */
  app.get('/api/osm/status', auth, async (req) => {
    return withUser(req.user!.sub, async (c) => {
      /**
       * One table, flat org predicate, so this stays an index scan however
       * large the queue gets. The equivalent number on the Contractors page
       * joins vendors under RLS, which is the query that fell over — this
       * one deliberately cannot.
       */
      const s = await c.query<{ status: string; n: string }>(
        `select status, count(*)::text as n from osm_queue group by status`);

      const by: Record<string, number> = {};
      for (const row of s.rows) by[row.status] = Number(row.n);

      const found = await c.query<{ n: string }>(
        `select count(*)::text as n from osm_queue where found_email is not null`);

      const last = await c.query<{ country: string | null; at: string | null }>(
        `select country, max(uploaded_at)::text as at
           from osm_queue group by country order by 2 desc nulls last limit 1`);

      const waiting  = by['waiting']  ?? 0;
      const ready    = by['ready']    ?? 0;
      const crawling = by['crawling'] ?? 0;
      const done     = by['done']     ?? 0;
      const failed   = by['failed']   ?? 0;

      return {
        waiting, ready, crawling, done, failed,
        found: Number(found.rows[0]?.n ?? 0),
        total: waiting + ready + crawling + done + failed,
        last_country: last.rows[0]?.country ?? null,
        last_upload: last.rows[0]?.at ?? null,
      };
    });
  });

  /* ---------------------------------------------------------------------- */
  app.post('/api/osm/run', auth, async (req, reply: FastifyReply) => {
    const parsed = runBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad_request', message: 'Bad batch size.' });
    }

    return withUser(req.user!.sub, async (c) => {
      /**
       * Releasing is the whole of "Run". The worker is already looping and
       * already knows how to read a website; it just has nothing to do until
       * rows turn 'ready'. No new process, no job to supervise, and stopping
       * is simply not releasing any more.
       */
      const r = await c.query(
        `with picked as (
           select id from osm_queue
            where status = 'waiting'
            order by uploaded_at, id
            limit $1
            for update skip locked)
         update osm_queue q set status = 'ready'
           from picked p where p.id = q.id`, [parsed.data.n]);

      return { released: r.rowCount ?? 0 };
    });
  });

  /* ---------------------------------------------------------------------- */
  /**
   * Stop, without losing anything.
   *
   * Put released rows back to waiting. Clear was the only way to halt a run
   * before this, and clear deletes — so stopping a batch meant throwing away
   * the other 128,000 rows with it. That is a demolition, not a cancel.
   *
   * Rows stuck in 'crawling' for more than fifteen minutes come back too.
   * Those are the ones a worker claimed and then died holding; nothing else
   * ever frees them, and they would sit out of reach for good.
   */
  app.post('/api/osm/stop', auth, async (req) => {
    return withUser(req.user!.sub, async (c) => {
      const r = await c.query(
        `update osm_queue
            set status = 'waiting', claimed_at = null
          where status = 'ready'
             or (status = 'crawling' and claimed_at < now() - interval '15 minutes')`);
      return { stopped: r.rowCount ?? 0 };
    });
  });

  /* ---------------------------------------------------------------------- */
  app.get('/api/osm/results', auth, async (req) => {
    const { q, only, limit, offset } = resultsQuery.parse(req.query);

    return withUser(req.user!.sub, async (c) => {
      const where: string[] = [];
      const args: unknown[] = [];

      if (only === 'found')  where.push(`found_email is not null`);
      if (only === 'empty')  where.push(`status = 'done' and found_email is null`);
      if (only === 'failed') where.push(`status = 'failed'`);
      if (only === 'all')    where.push(`status in ('done','failed')`);

      if (q) {
        // Three columns, one parameter. lower(name) and host are indexed;
        // found_email is not, but it only ever runs alongside the other two.
        args.push(`%${q.toLowerCase()}%`);
        where.push(`(lower(name) like $${args.length}
                     or host like $${args.length}
                     or lower(found_email) like $${args.length})`);
      }

      const clause = where.length ? 'where ' + where.join(' and ') : '';

      const rows = await c.query(
        `select id, osm_id, name, website, host, city, country,
                found_email, emails, confidence, source_url,
                status, error, crawled_at
           from osm_queue
           ${clause}
          order by crawled_at desc nulls last, id
          limit $${args.length + 1} offset $${args.length + 2}`,
        [...args, limit, offset]);

      const total = await c.query<{ n: string }>(
        `select count(*)::text as n from osm_queue ${clause}`, args);

      return { rows: rows.rows, total: Number(total.rows[0]?.n ?? 0) };
    });
  });

  /* ---------------------------------------------------------------------- */
  /** Clear everything not yet visited. The finished rows stay — they are the
   *  record of what was read, and removing them would make a re-upload crawl
   *  the same sites again. */
  app.post('/api/osm/clear', auth, async (req) => {
    return withUser(req.user!.sub, async (c) => {
      const r = await c.query(
        `delete from osm_queue where status in ('waiting','ready')`);
      return { deleted: r.rowCount ?? 0 };
    });
  });
}

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { badRequest, forbidden } from '../../lib/errors.js';

/**
 * Settings, trades and the threshold-change action.
 *
 * The important endpoint here is POST /api/settings/apply-thresholds. Changing
 * min_reviews is not just an UPDATE: existing vendors have a stored `qualified`
 * flag, and vendors that newly qualify were never crawled. Doing those two
 * steps by hand and forgetting one is how you end up with a table that says
 * 500 vendors and an export that has 400.
 */

const KNOWN = {
  min_rating:           { min: 0,  max: 50,     note: 'tenths, so 43 = 4.3 stars' },
  min_reviews:          { min: 0,  max: 5000,   note: '' },
  max_crawl:            { min: 1,  max: 5000,   note: 'sites per crawl run' },
  templates_per_pass:   { min: 1,  max: 7,      note: 'of the 7 query phrasings' },
  max_pages:            { min: 1,  max: 3,      note: 'EVERY PAGE IS A BILLED CALL' },
  service_radius_miles: { min: 1,  max: 100,    note: '' },
  monthly_query_budget: { min: 0,  max: 100000, note: '1000 = the Google free tier' },
  monthly_email_target: { min: 1,  max: 100000, note: '' },
  // 0 disables retention entirely, which is a legitimate choice for a US-only
  // account and a bad one the moment you hold a UK or EU address.
  retention_days:       { min: 0,  max: 3650,
                          note: 'delete addresses after this many days. 0 = never' },
  // A VIEW filter, not a collection rule. The worker keeps storing every
  // address it finds on a vendor's own site; this decides which ones the app
  // shows and counts. Deliberately reversible: on last month's real numbers
  // it takes 200 contactable down to 67, and if that turns out to be the
  // wrong trade nobody has to pay Google to find them again.
  high_confidence_only: { min: 0,  max: 1,
                          note: '1 = show and count only HIGH-confidence addresses' },
} as const;

export default async function settingsRoutes(app: FastifyInstance) {
  const auth  = { preHandler: (r: FastifyRequest) => app.authenticate(r) };
  const admin = { preHandler: (r: FastifyRequest) => app.requireAdmin(r) };

  app.get('/api/settings', auth, async (req, reply) => {
    const r = await req.db((c) => c.query('select key, value from settings'));
    const out: Record<string, unknown> = {};
    for (const row of r.rows) out[row.key] = row.value;
    return reply.send({
      values: out,
      schema: Object.fromEntries(Object.entries(KNOWN).map(([k, v]) => [k, v])),
    });
  });

  app.put('/api/settings', admin, async (req, reply) => {
    const body = z.record(z.string(), z.number().int()).safeParse(req.body);
    if (!body.success) throw badRequest('Settings must be a map of integers');

    const bad = Object.entries(body.data).filter(([k, v]) => {
      const spec = KNOWN[k as keyof typeof KNOWN];
      return !spec || v < spec.min || v > spec.max;
    });
    if (bad.length) {
      throw badRequest(`Unknown or out-of-range: ${bad.map(([k]) => k).join(', ')}`,
        Object.fromEntries(bad.map(([k]) => [k, KNOWN[k as keyof typeof KNOWN] ?? 'unknown'])));
    }

    await req.db(async (c) => {
      for (const [k, v] of Object.entries(body.data)) {
        await c.query(
          `insert into settings (org_id, key, value)
           values (current_org_id(), $1, to_jsonb($2::int))
           on conflict (org_id, key) do update set value = excluded.value`, [k, v]);
      }
    });

    const changesThresholds = 'min_rating' in body.data || 'min_reviews' in body.data;
    return reply.send({
      ok: true,
      // Tell the caller it has more to do, rather than silently leaving the
      // vendor table inconsistent with the settings that produced it.
      requalify_required: changesThresholds,
      hint: changesThresholds
        ? 'Thresholds changed. POST /api/settings/apply-thresholds to update existing vendors and queue newly qualifying ones. Costs nothing at Google.'
        : undefined,
    });
  });

  /**
   * Apply changed thresholds to everything already collected.
   *
   * Two steps, deliberately atomic from the caller's point of view:
   *   requalify()               recompute the stored flag from current settings
   *   requeue_newly_qualified() queue vendors that now pass but were never crawled
   *
   * No Google spend — every one of these vendors was already paid for.
   */
  app.post('/api/settings/apply-thresholds', admin, async (req, reply) => {
    const r = await req.db(async (c) => {
      // Both wrappers derive the org from the session (see migration 015), so
      // there is no org id in flight for a caller to tamper with.
      const rq = await c.query('select * from api_requalify()');
      const queued = await c.query<{ n: number }>(
        'select api_requeue_newly_qualified() n');
      return { ...rq.rows[0], queued: queued.rows[0]!.n };
    });
    req.log.info(r, 'thresholds applied');
    return reply.send({
      ...r,
      note: r.queued > 0
        ? `${r.queued} vendors queued for crawling. Run the crawler to collect their addresses — no Google cost.`
        : 'Nothing new to crawl.',
    });
  });

  // ------------------------------------------------------------------ trades
  app.get('/api/trades', auth, async (req, reply) => {
    // Labels come from the org's country. `trade_key` travels with every row
    // so the frontend can key off something stable while displaying the local
    // word — a UK user picks "heating engineer", the queue still says hvac.
    const r = await req.db((c) => c.query(
      `select lt.id, lt.trade_key, lt.label, lt.aliases, lt.active,
              lt.sort_order, lt.query_templates,
              (select count(*)::int from town_trades tt where tt.trade_id = lt.id)
                as queued
         from api_localised_trades() lt`));
    return reply.send(r.rows);
  });

  // ---------------------------------------------------------------- country
  app.get('/api/countries', auth, async (req, reply) => {
    const r = await req.db((c) => c.query(
      // geonames_ready is COMPUTED, not read from the stored column. A flag
      // set by a loader script is stale the moment someone truncates a table
      // or restores a backup, and "ready" that is not actually ready is the
      // exact failure this field exists to prevent.
      `select c.code, c.name, c.postcode_label, c.postcode_example,
              c.region_label, c.currency, c.active,
              exists (select 1 from zip_codes z where z.country = c.code)
                as geonames_ready,
              (select count(*)::int from zip_codes z where z.country = c.code)
                as postcodes,
              c.code = org_country(current_org_id()) as selected
         from countries c order by c.sort_order, c.name`));
    return reply.send(r.rows);
  });

  /**
   * Change the account's country.
   *
   * Deliberately account-level, not per user: the trade vocabulary and the
   * postcode format have to agree with the data already collected. Two people
   * in one org seeing different words for the same contractor would be worse
   * than either of them seeing the wrong word.
   */
  app.put('/api/settings/country', admin, async (req, reply) => {
    const body = z.object({ country: z.string().length(2) }).safeParse(req.body);
    if (!body.success) throw badRequest('Send { country: "US" }');

    try {
      const r = await req.db(async (c) => {
        const set = await c.query<{ api_set_country: string }>(
          'select api_set_country($1) as api_set_country', [body.data.country]);
        const country = set.rows[0]!.api_set_country;
        const info = await c.query(
          `select c.code, c.name, c.postcode_label, c.postcode_example,
                  c.region_label,
                  exists (select 1 from zip_codes z where z.country = c.code)
                    as geonames_ready
             from countries c where c.code = $1`, [country]);
        const towns = await c.query<{ n: number }>(
          'select count(*)::int n from towns');
        return { ...info.rows[0], towns_already_covered: towns.rows[0]!.n };
      });

      return reply.send({
        ...r,
        // Say this plainly rather than letting someone add a UK postcode and
        // watch it silently fail to resolve.
        note: r.geonames_ready
          ? undefined
          : `Trade names are now ${r.name}. Postcode lookup for ${r.name} `
          + 'arrives in Task 3.2 — adding coverage there will not resolve yet.',
      });
    } catch (err) {
      if (/unknown or inactive country/.test((err as Error).message)) {
        throw badRequest('That country is not available yet.');
      }
      throw err;
    }
  });

  app.patch('/api/trades/:id', admin, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid trade id');
    const body = z.object({
      active: z.boolean().optional(),
      sort_order: z.number().int().min(0).max(999).optional(),
      query_templates: z.array(z.string().min(3)).length(7).optional(),
    }).safeParse(req.body);
    if (!body.success) throw badRequest('Invalid trade update', body.error.issues);

    // Global seed rows are shared; an org edits by creating its own override.
    const r = await req.db((c) => c.query(
      `update trades set
         active          = coalesce($2, active),
         sort_order      = coalesce($3, sort_order),
         query_templates = coalesce($4, query_templates)
       where id = $1 and org_id = current_org_id()
       returning *`,
      [id.data, body.data.active ?? null, body.data.sort_order ?? null,
       body.data.query_templates ?? null]));

    if (!r.rowCount) {
      throw forbidden(
        'That is a global trade. Create an org-specific override to change it.');
    }
    return reply.send(r.rows[0]);
  });

  // ======================================================================
  // Data protection
  //
  // Not legal advice, and every response says so. What is provided here is
  // the MECHANISM — a retention period that is actually enforced, a recorded
  // lawful basis, and erasure that works. The policy is someone's decision.
  // ======================================================================

  const LAWFUL_BASES = [
    'legitimate interest',
    'consent',
    'contract',
    'not set',
  ] as const;

  app.get('/api/privacy', auth, async (req, reply) => {
    const r = await req.db(async (c) => {
      const preview = await c.query('select * from api_retention_preview()');
      const basis = await c.query<{ v: string }>(
        `select value #>> '{}' as v from settings
          where org_id = current_org_id() and key = 'lawful_basis'`);
      const country = await c.query<{ code: string; name: string }>(
        `select c.code, c.name from countries c
          where c.code = org_country(current_org_id())`);
      const requests = await c.query(
        `select id, kind, subject, requested_at, completed_at, outcome,
                vendors_affected
           from data_requests order by requested_at desc limit 20`);
      return {
        ...preview.rows[0],
        lawful_basis: basis.rows[0]?.v ?? 'not set',
        country: country.rows[0],
        recent_requests: requests.rows,
        options: LAWFUL_BASES,
      };
    });

    // GDPR applies to the DATA SUBJECT's location, not ours. A US account
    // holding a UK contractor's address is still in scope, so this is keyed
    // off the account country rather than assumed away.
    const inScope = ['GB', 'IE', 'DE', 'FR', 'ES', 'NL'].includes(r.country?.code ?? '');
    return reply.send({
      ...r,
      gdpr_applies: inScope,
      note: inScope
        ? `You hold contact details for people in ${r.country.name}, so UK GDPR / `
          + 'GDPR applies. Set a retention period and a lawful basis, and honour '
          + 'erasure requests. This tool provides the mechanism, not the advice — '
          + 'confirm the policy with someone qualified.'
        : 'Retention is enforced regardless of country. It is good practice, and '
          + 'it becomes a legal requirement the moment you add UK, Irish or EU '
          + 'coverage.',
    });
  });

  app.put('/api/privacy/basis', admin, async (req, reply) => {
    const body = z.object({
      lawful_basis: z.enum(LAWFUL_BASES),
    }).safeParse(req.body);
    if (!body.success) {
      throw badRequest(`Lawful basis must be one of: ${LAWFUL_BASES.join(', ')}`);
    }
    await req.db((c) => c.query(
      `insert into settings (org_id, key, value)
       values (current_org_id(), 'lawful_basis', to_jsonb($1::text))
       on conflict (org_id, key) do update set value = excluded.value`,
      [body.data.lawful_basis]));
    return reply.send({ lawful_basis: body.data.lawful_basis });
  });

  /**
   * Erase a contractor's contact details on request.
   *
   * Deletes the ADDRESSES and tombstones the vendor. A company name and
   * rating are not personal data; an email address is. The tombstone is what
   * stops next month's sweep collecting them again — an erasure that lasts
   * four weeks is not an erasure.
   */
  app.post('/api/privacy/erase', admin, async (req, reply) => {
    const body = z.object({ email: z.string().email() }).safeParse(req.body);
    if (!body.success) throw badRequest('Provide the email address to erase');

    const r = await req.db((c) => c.query<{ n: number }>(
      'select api_erase_contact($1) n', [body.data.email]));
    req.log.info({ n: r.rows[0]!.n }, 'erasure request honoured');
    return reply.send({
      erased: r.rows[0]!.n,
      note: r.rows[0]!.n > 0
        ? 'Addresses deleted and the contractor marked do-not-collect, so a '
          + 'future search will not pick them up again.'
        : 'No matching address was held. Recorded anyway, so there is a record '
          + 'that the request was received and answered.',
    });
  });

  /** Run retention now. Admin-only; the worker also does this daily. */
  app.post('/api/privacy/retention/run', admin, async (req, reply) => {
    const r = await req.db((c) => c.query<{ n: number }>(
      'select api_enforce_retention() n'));
    return reply.send({ deleted: r.rows[0]!.n });
  });
}


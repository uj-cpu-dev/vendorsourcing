import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { badRequest, notFound } from '../../lib/errors.js';

/**
 * Market news — read only.
 *
 * The API never fetches a feed. It serves rows the worker already collected,
 * so the screen is a single indexed query and a publisher sees one request an
 * hour from us rather than one per visitor.
 */
export default async function newsRoutes(app: FastifyInstance) {
  const auth = { preHandler: (r: FastifyRequest) => app.authenticate(r) };

  app.get('/api/news', auth, async (req, reply) => {
    const f = z.object({
      source: z.string().max(60).optional(),
      q: z.string().trim().max(120).optional(),
      limit: z.coerce.number().int().min(1).max(60).default(20),
      offset: z.coerce.number().int().min(0).max(5000).default(0),
    }).safeParse(req.query);
    if (!f.success) throw badRequest('Invalid filter', f.error.issues);

    const params: unknown[] = [];
    const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const where: string[] = [];
    if (f.data.source) where.push(`source = ${p(f.data.source)}`);
    if (f.data.q) {
      const i = p(f.data.q);
      where.push(`(title ilike '%'||${i}||'%' or summary ilike '%'||${i}||'%')`);
    }

    // `saved` is per-user, so it is a lateral EXISTS rather than a join —
    // one row per article regardless of how many people bookmarked it.
    const rows = await req.db((c) => c.query(
      `select a.id, a.title, a.summary, a.url, a.image_url, a.source, a.author,
              a.published_at, a.fetched_at, a.topics, a.insight,
              exists (select 1 from news_bookmarks b
                       where b.article_id = a.id and b.user_id = app_user_id())
                as saved,
              coalesce((select json_agg(m order by m.contractors desc)
                          from article_matches(current_org_id(), a.id) m), '[]')
                as matches,
              article_topics(a.id) as market_topics
         from news_articles a
        ${where.length ? 'where ' + where.join(' and ') : ''}
        order by a.published_at desc
        limit ${f.data.limit} offset ${f.data.offset}`, params));

    // A plain array, matching what the News screen already expects from 2.1.
    return reply.send(rows.rows);
  });

  /** Saved articles, newest bookmark first. */
  app.get('/api/news/saved', auth, async (req, reply) => {
    const r = await req.db((c) => c.query(
      `select a.id, a.title, a.summary, a.url, a.image_url, a.source, a.author,
              a.published_at, a.fetched_at, a.topics, a.insight,
              true as saved, b.note, b.created_at as saved_at,
              coalesce((select json_agg(m order by m.contractors desc)
                          from article_matches(current_org_id(), a.id) m), '[]')
                as matches,
              article_topics(a.id) as market_topics
         from news_bookmarks b
         join news_articles a on a.id = b.article_id
        where b.user_id = app_user_id()
        order by b.created_at desc limit 100`));
    return reply.send(r.rows);
  });

  /**
   * Save / unsave. Idempotent in both directions — double-clicking a bookmark
   * should not error, and un-saving something already gone is a no-op.
   */
  app.put('/api/news/:id/save', auth, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid article id');
    const body = z.object({ note: z.string().max(2000).optional() })
      .safeParse(req.body ?? {});
    if (!body.success) throw badRequest('Invalid note', body.error.issues);

    const r = await req.db((c) => c.query(
      `insert into news_bookmarks (user_id, article_id, note)
       select app_user_id(), a.id, $2 from news_articles a where a.id = $1
       on conflict (user_id, article_id) do update
          set note = coalesce(excluded.note, news_bookmarks.note)
       returning article_id`, [id.data, body.data.note ?? null]));

    // Zero rows means the article is not visible to this org — RLS on the
    // SELECT half of the insert did its job.
    if (!r.rowCount) throw notFound('No such article');
    return reply.send({ saved: true });
  });

  app.delete('/api/news/:id/save', auth, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) throw badRequest('Invalid article id');
    await req.db((c) => c.query(
      `delete from news_bookmarks
        where user_id = app_user_id() and article_id = $1`, [id.data]));
    return reply.send({ saved: false });
  });

  /** Which sources have articles, for a filter row. */
  app.get('/api/news/sources', auth, async (req, reply) => {
    const r = await req.db((c) => c.query(
      `select source, count(*)::int as articles, max(published_at) as latest
         from news_articles group by source order by source`));
    return reply.send(r.rows);
  });

  /**
   * Feed health — is anything actually arriving?
   *
   * Same reasoning as the worker heartbeat: a news page with no articles and
   * a news page whose feeds are all 403ing look identical, and the difference
   * should not require SSH to answer.
   */
  app.get('/api/news/feeds', auth, async (req, reply) => {
    const r = await req.db((c) => c.query(
      `select id, source, url, homepage, active, poll_minutes,
              last_fetch_at, last_success_at, last_status, last_error,
              consecutive_failures, articles
         from news_feed_health order by source`));
    return reply.send(r.rows);
  });
}

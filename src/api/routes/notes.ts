import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { badRequest, notFound } from '../../lib/errors.js';

/**
 * The dashboard scratchpad, and the activity feed.
 *
 * Both are org-wide and readable by anyone signed in, including reps. That is
 * deliberate: a note saying "chasing Snyder on Tuesday" is worth nothing if
 * only its author can see it, and the whole reason to keep it here rather than
 * in a text file is that a colleague reads it before duplicating the work.
 *
 * Writes are not admin-gated either. Reps are the people doing the outreach,
 * and a reminder list they cannot add to is a reminder list they will not use.
 * Nothing here spends money or changes a contractor's data.
 */
export default async function noteRoutes(app: FastifyInstance) {
  const auth = { preHandler: (r: FastifyRequest) => app.authenticate(r) };

  const COLOURS = ['yellow', 'teal', 'coral', 'violet'] as const;

  app.get('/api/notes', auth, async (req, reply) => {
    const r = await req.db((c) => c.query('select * from api_notes()'));
    return reply.send(r.rows);
  });

  app.post('/api/notes', auth, async (req, reply) => {
    const body = z.object({
      // Trimmed before length-checking, so a note of five spaces is rejected
      // as empty rather than accepted as five characters.
      body: z.string().trim().min(1).max(500),
      colour: z.enum(COLOURS).default('yellow'),
    }).safeParse(req.body ?? {});
    if (!body.success) throw badRequest('A note needs some text', body.error.issues);

    const r = await req.db((c) => c.query<{ id: string }>(
      'select api_note_add($1,$2) id', [body.data.body, body.data.colour]));
    return reply.code(201).send({ id: r.rows[0]!.id });
  });

  /** Tick or untick. Returns the new state rather than assuming a direction. */
  app.post('/api/notes/:id/toggle', auth, async (req, reply) => {
    const p = z.object({ id: z.string().uuid() }).safeParse(req.params);
    if (!p.success) throw badRequest('Invalid note id');

    try {
      const r = await req.db((c) => c.query<{ done: boolean }>(
        'select api_note_toggle($1) done', [p.data.id]));
      return reply.send({ done: r.rows[0]!.done });
    } catch (err) {
      if ((err as { code?: string }).code === 'P0002') throw notFound('No such note');
      throw err;
    }
  });

  app.delete('/api/notes/:id', auth, async (req, reply) => {
    const p = z.object({ id: z.string().uuid() }).safeParse(req.params);
    if (!p.success) throw badRequest('Invalid note id');

    try {
      await req.db((c) => c.query('select api_note_delete($1)', [p.data.id]));
      return reply.code(204).send();
    } catch (err) {
      if ((err as { code?: string }).code === 'P0002') throw notFound('No such note');
      throw err;
    }
  });

  /** What has happened lately, across the whole org. */
  app.get('/api/activity', auth, async (req, reply) => {
    const q = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(25),
    }).safeParse(req.query ?? {});
    if (!q.success) throw badRequest('Invalid limit', q.error.issues);

    const r = await req.db((c) => c.query(
      'select * from api_recent_activity($1)', [q.data.limit]));
    return reply.send(r.rows);
  });
}

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withUser } from '../../lib/db.js';
import { snapshotsEnabled, snapshotKey, putUrl, getUrl, headSize, remove }
  from '../../lib/mxsnapshot.js';

/**
 * The MX resolver tab's endpoints.
 *
 *   POST /api/mx/domains    queue domain names for resolving
 *   GET  /api/mx/status     how many are waiting, and what the answers are
 *   POST /api/mx/verdicts   the answers for a given set of domains
 *   POST /api/mx/runs       record that a file was fed in
 *   POST /api/mx/runs/:id   fill in that run's totals once it finishes
 *   GET  /api/mx/runs       the last 50 runs, newest first
 *   POST   /api/mx/runs/:id/snapshot-url  a presigned PUT for the result
 *   POST   /api/mx/runs/:id/snapshot      confirm it landed, and record it
 *   GET    /api/mx/runs/:id/download      a presigned GET for it later
 *   DELETE /api/mx/runs/:id               remove the file and the row
 *
 * The snapshot bytes never pass through here: the browser PUTs straight
 * to S3 with a signed URL. A country list is tens of megabytes and has
 * no business sitting in a request body.
 *
 * NO ADDRESSES ARE SENT HERE, and that is the design rather than an
 * accident. The browser reads the CSV, pulls out the distinct domains and
 * posts only those. The contact list never leaves the machine it is on,
 * and this box never has to store a 30MB file or a million rows.
 *
 * CHUNKED, FOR THE SAME REASON THE QUEUE IS. Fastify's bodyLimit is 1MB,
 * and 137,000 domain names is about 3MB. The browser posts in batches.
 *
 * A domain here is a public fact, the same for every tenant, so mx_domain
 * is not scoped per org. Resolving the same domain once per customer would
 * be slow and rude, in that order.
 */

const MAX_PER_CALL = 5000;

// Shape only. Whether a domain exists is the worker's job, not the
// regex's. Length is clipped rather than rejected: one odd row in a
// 137,000-line file should not fail the whole call.
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

const body = z.object({
  domains: z.array(z.string()).max(MAX_PER_CALL),
});

// A filename is free text from a file dialog, so it is clipped rather
// than validated. It is only ever rendered as text.
// The id comes from the browser rather than a sequence. bigserial needs
// a sequence, a sequence needs its own grant, and that grant was missing
// — which is what made every insert here fail silently. See 038.
const RUN_ID = /^[A-Za-z0-9_-]{8,64}$/;

const runStart = z.object({
  id:          z.string().regex(RUN_ID),
  filename:    z.string().min(1).max(300),
  addresses:   z.number().int().min(0),
  domains:     z.number().int().min(0),
  newDomains:  z.number().int().min(0),
});

const runDone = z.object({
  deliverable: z.number().int().min(0),
  dead:        z.number().int().min(0),
  unresolved:  z.number().int().min(0).optional(),
});

const snapshotDone = z.object({ key: z.string().min(1).max(400) });

function clean(raw: string[]): string[] {
  const out = new Set<string>();
  for (const d of raw) {
    const v = String(d ?? '').trim().toLowerCase().slice(0, 253);
    if (v && DOMAIN_RE.test(v)) out.add(v);
  }
  return [...out];
}

export default async function mxRoutes(app: FastifyInstance): Promise<void> {
  const auth = { preHandler: (r: FastifyRequest) => app.authenticate(r) };

  app.post('/api/mx/domains', auth, async (req, reply) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success) {
      // An explicit 400. A ZodError thrown from here becomes a generic 500
      // and tells the person nothing, which has happened before.
      return reply.code(400).send({
        error: 'send { "domains": ["example.com", ...] }, '
          + `at most ${MAX_PER_CALL} at a time`,
      });
    }
    const domains = clean(parsed.data.domains);
    if (domains.length === 0) return { added: 0, queued: 0, skipped: parsed.data.domains.length };

    return withUser(req.user!.sub, async (c) => {
      // on conflict do nothing: a domain already answered keeps its answer
      // and its queued_at, so re-uploading a list costs nothing.
      const r = await c.query<{ domain: string }>(
        `insert into mx_domain (domain)
         select unnest($1::text[])
         on conflict (domain) do nothing
         returning domain`,
        [domains],
      );
      return {
        added: r.rowCount ?? 0,
        queued: domains.length,
        skipped: parsed.data.domains.length - domains.length,
      };
    });
  });

  app.get('/api/mx/status', auth, async (req) =>
    withUser(req.user!.sub, async (c) => {
      const r = await c.query<{ verdict: string | null; n: string }>(
        `select verdict, count(*) as n from mx_domain group by verdict`,
      );
      const by = (v: string | null): number =>
        Number(r.rows.find((x) => x.verdict === v)?.n ?? 0);
      return {
        pending: by(null),
        mx: by('mx'),
        a: by('a'),
        dead: by('dead'),
        total: r.rows.reduce((s, x) => s + Number(x.n), 0),
      };
    }));

  app.post('/api/mx/verdicts', auth, async (req, reply) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: `send { "domains": [...] }, at most ${MAX_PER_CALL} at a time`,
      });
    }
    const domains = clean(parsed.data.domains);
    if (domains.length === 0) return { verdicts: {} };

    return withUser(req.user!.sub, async (c) => {
      const r = await c.query<{ domain: string; verdict: string | null }>(
        `select domain, verdict from mx_domain where domain = any($1::text[])`,
        [domains],
      );
      const verdicts: Record<string, string | null> = {};
      for (const row of r.rows) verdicts[row.domain] = row.verdict;
      return { verdicts };
    });
  });

  // ── run history ────────────────────────────────────────────────────
  // Opened when a file is started, closed when its last domain answers.
  // A run left open means the tab was shut partway; that is information
  // worth keeping, so it is not cleaned up.

  app.post('/api/mx/runs', auth, async (req, reply) => {
    const parsed = runStart.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'send { filename, addresses, domains, newDomains }',
      });
    }
    const v = parsed.data;
    return withUser(req.user!.sub, async (c) => {
      await c.query(
        `insert into mx_run (id, filename, addresses, domains, new_domains)
         values ($1, $2, $3, $4, $5)
         on conflict (id) do nothing`,
        [v.id, v.filename.slice(0, 300), v.addresses, v.domains, v.newDomains],
      );
      return { id: v.id };
    });
  });

  app.post('/api/mx/runs/:id', auth, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    if (!RUN_ID.test(id)) {
      return reply.code(400).send({ error: 'bad run id' });
    }
    const parsed = runDone.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'send { deliverable, dead }' });
    }
    const v = parsed.data;
    return withUser(req.user!.sub, async (c) => {
      // coalesce: a later call without a key must not wipe the one we
      // already have, which happens when totals are refreshed.
      const r = await c.query(
        `update mx_run
            set deliverable = $2,
                dead        = $3,
                unresolved  = coalesce($4, unresolved),
                finished_at = now()
          where id = $1`,
        [id, v.deliverable, v.dead, v.unresolved ?? null],
      );
      if ((r.rowCount ?? 0) === 0) return reply.code(404).send({ error: 'no such run' });
      return { ok: true };
    });
  });

  // ── snapshots ──────────────────────────────────────────────────────

  app.post('/api/mx/runs/:id/snapshot-url', auth, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    if (!RUN_ID.test(id)) return reply.code(400).send({ error: 'bad run id' });
    if (!snapshotsEnabled()) {
      return reply.code(503).send({ error: 'snapshots are not configured' });
    }
    return withUser(req.user!.sub, async (c) => {
      const r = await c.query<{ filename: string }>(
        `select filename from mx_run where id = $1`, [id],
      );
      const row = r.rows[0];
      if (!row) return reply.code(404).send({ error: 'no such run' });
      const key = snapshotKey(id, row.filename);
      return { url: await putUrl(key), key };
    });
  });

  /**
   * Called after the browser's PUT. The key is only written once we have
   * looked in the bucket and found the object: a PUT can answer 200 and
   * still leave nothing fetchable, and a History row offering a download
   * that 404s is worse than one that admits it has no file.
   */
  app.post('/api/mx/runs/:id/snapshot', auth, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    if (!RUN_ID.test(id)) return reply.code(400).send({ error: 'bad run id' });
    const parsed = snapshotDone.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'send { key }' });

    return withUser(req.user!.sub, async (c) => {
      const r = await c.query<{ filename: string }>(
        `select filename from mx_run where id = $1`, [id],
      );
      const row = r.rows[0];
      if (!row) return reply.code(404).send({ error: 'no such run' });

      // The key is derived here, not trusted from the body, so nothing
      // can point a run at an object belonging to something else.
      const key = snapshotKey(id, row.filename);
      if (parsed.data.key !== key) {
        return reply.code(400).send({ error: 'that key is not this run' });
      }

      const bytes = await headSize(key);
      if (bytes === null) {
        return reply.code(409).send({
          error: 'the upload is not in the bucket — nothing was recorded',
        });
      }
      await c.query(
        `update mx_run set s3_key = $2, snapshot_bytes = $3 where id = $1`,
        [id, key, bytes],
      );
      return { ok: true, bytes };
    });
  });

  app.delete('/api/mx/runs/:id', auth, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    if (!RUN_ID.test(id)) return reply.code(400).send({ error: 'bad run id' });
    return withUser(req.user!.sub, async (c) => {
      const r = await c.query<{ s3_key: string | null }>(
        `select s3_key from mx_run where id = $1`, [id],
      );
      const row = r.rows[0];
      if (!row) return reply.code(404).send({ error: 'no such run' });

      // The object goes first. If that fails, the row stays and the file
      // stays with it — better than a row vanishing while its file is
      // left behind in the bucket with nothing pointing at it.
      if (row.s3_key) {
        const gone = await remove(row.s3_key);
        if (!gone) {
          return reply.code(502).send({
            error: 'could not remove the file from S3 — nothing was deleted',
          });
        }
      }
      await c.query(`delete from mx_run where id = $1`, [id]);
      return reply.code(204).send();
    });
  });

  app.get('/api/mx/runs/:id/download', auth, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    if (!RUN_ID.test(id)) return reply.code(400).send({ error: 'bad run id' });
    return withUser(req.user!.sub, async (c) => {
      const r = await c.query<{ s3_key: string | null; filename: string }>(
        `select s3_key, filename from mx_run where id = $1`, [id],
      );
      const row = r.rows[0];
      if (!row) return reply.code(404).send({ error: 'no such run' });
      if (!row.s3_key) return reply.code(404).send({ error: 'no snapshot for that run' });
      const url = await getUrl(row.s3_key,
        row.filename.replace(/\.csv$/i, '') + '-deliverable.csv');
      if (!url) return reply.code(503).send({ error: 'snapshots are not configured' });
      return { url };
    });
  });

  app.get('/api/mx/runs', auth, async (req) =>
    withUser(req.user!.sub, async (c) => {
      const r = await c.query<{
        id: string; filename: string; started_at: Date; finished_at: Date | null;
        addresses: number; domains: number; new_domains: number;
        deliverable: number | null; dead: number | null; unresolved: number | null;
        s3_key: string | null; snapshot_bytes: string | null;
      }>(
        `select id, filename, started_at, finished_at,
                addresses, domains, new_domains,
                deliverable, dead, unresolved, s3_key, snapshot_bytes
           from mx_run order by started_at desc limit 50`,
      );
      return {
        snapshots: snapshotsEnabled(),
        runs: r.rows.map((x) => ({
          id:          x.id,
          filename:    x.filename,
          startedAt:   x.started_at,
          finishedAt:  x.finished_at,
          addresses:   x.addresses,
          domains:     x.domains,
          newDomains:  x.new_domains,
          deliverable: x.deliverable,
          dead:        x.dead,
          unresolved:  x.unresolved,
          // bigint comes back as a string from pg; the UI wants a number
          bytes:       x.snapshot_bytes === null ? null : Number(x.snapshot_bytes),
          hasFile:     x.s3_key !== null,
        })),
      };
    }));
}

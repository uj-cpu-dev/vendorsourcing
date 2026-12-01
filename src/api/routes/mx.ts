import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withUser } from '../../lib/db.js';

/**
 * The MX resolver tab's endpoints.
 *
 *   POST /api/mx/domains    queue domain names for resolving
 *   GET  /api/mx/status     how many are waiting, and what the answers are
 *   POST /api/mx/verdicts   the answers for a given set of domains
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
}

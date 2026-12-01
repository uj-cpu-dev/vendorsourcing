import { withOwner } from '../lib/db.js';
import { strictMx, type Verdict } from './mxstrict.js';

/**
 * The resolver tab's queue: rows in mx_domain with no verdict yet.
 *
 * PACE. A network interface gets 1024 packets a second to link-local
 * services, and DNS shares that budget with the instance metadata service
 * and NTP. Each domain costs one or two queries, so ten at a time lands
 * near 200 a second — well under, and still about twelve minutes for
 * 137,000 domains. Going faster buys a few minutes and risks the rejected
 * packets that make the answers worthless.
 *
 * A domain that gives no answer is NOT written. Its attempt count goes up
 * and it goes to the back of the queue, so a bad minute on the network
 * costs a retry rather than a wrong answer that is remembered forever.
 */

const MAX_ATTEMPTS = 4;

export async function pendingMxCount(): Promise<number> {
  return withOwner(async (c) => {
    const r = await c.query<{ n: string }>(
      `select count(*) as n from mx_domain
        where verdict is null and attempts < $1`,
      [MAX_ATTEMPTS],
    );
    return Number(r.rows[0]?.n ?? 0);
  });
}

export interface MxBatchResult {
  checked: number;
  settled: number;
  unanswered: number;
}

export async function runMxBatch(opts: {
  limit?: number;
  concurrency?: number;
  log?: (m: string) => void;
  beat?: () => void;
} = {}): Promise<MxBatchResult> {
  const limit = count(opts.limit, 2000, 'limit');
  const concurrency = count(opts.concurrency, 10, 'concurrency');
  const log = opts.log ?? (() => {});

  const domains = await withOwner(async (c) => {
    const r = await c.query<{ domain: string }>(
      `select domain from mx_domain
        where verdict is null and attempts < $2
        order by queued_at
        limit $1`,
      [limit, MAX_ATTEMPTS],
    );
    return r.rows.map((x) => x.domain);
  });

  if (domains.length === 0) return { checked: 0, settled: 0, unanswered: 0 };

  const answers: Array<{ domain: string; verdict: Verdict; detail: string }> = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (;;) {
        const i = next++;
        if (i >= domains.length) return;
        const domain = domains[i]!;
        const a = await strictMx(domain);
        answers.push({ domain, verdict: a.verdict, detail: a.detail });
        // Tell systemd we are alive — a long batch must not look hung.
        if (answers.length % 200 === 0) opts.beat?.();
      }
    }),
  );

  let settled = 0;
  let unanswered = 0;
  await withOwner(async (c) => {
    for (const a of answers) {
      if (a.verdict === 'unknown') {
        await c.query(
          `update mx_domain
              set attempts = attempts + 1, queued_at = now()
            where domain = $1`,
          [a.domain],
        );
        unanswered++;
      } else {
        await c.query(
          `update mx_domain
              set verdict = $2, detail = $3,
                  checked_at = now(), attempts = attempts + 1
            where domain = $1`,
          [a.domain, a.verdict, a.detail],
        );
        settled++;
      }
    }
  });

  log(`mx: ${settled} settled, ${unanswered} no answer, of ${domains.length}`);
  return { checked: domains.length, settled, unanswered };
}

/**
 * `??` does not catch NaN — Number() of an unset environment variable gives
 * NaN, and NaN sails straight through `??` into the query. That cost this
 * project a live afternoon once already.
 */
function count(v: unknown, fallback: number, name: string): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

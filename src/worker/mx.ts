import { resolveMx } from 'node:dns/promises';
import type pg from 'pg';

/**
 * MX validation — the only check that represents a genuine bounce risk.
 *
 * v3 L735: resolve MX, non-empty answer required. On Node this is
 * dns/promises.resolveMx; there is no Deno.resolveDns question to settle,
 * which is one of the reasons EC2 was the right call.
 *
 * Cached in the `mx_cache` table rather than in memory: the crawl runs across
 * many vendors and restarts, and a DNS lookup per address would be both slow
 * and rude. Franchise domains repeat constantly.
 */

export type MxLookup = (domain: string) => Promise<boolean>;

/** The real one. Never throws — a lookup failure is a negative, not an error. */
export const liveMxLookup: MxLookup = async (domain) => {
  try {
    const records = await resolveMx(domain);
    return records.length > 0;
  } catch {
    // NXDOMAIN, SERVFAIL, timeout — all mean "we cannot deliver here".
    return false;
  }
};

export interface MxChecker {
  check(domain: string): Promise<boolean>;
  stats(): { hits: number; misses: number; valid: number; invalid: number };
}

/**
 * TTL matters: a domain that had no MX last month may have one now, and a
 * negative answer is the one that costs you a vendor. 30 days is long enough
 * to make the cache useful and short enough that a fixed domain recovers.
 */
export function createMxChecker(
  c: pg.PoolClient, lookup: MxLookup = liveMxLookup, ttlDays = 30,
): MxChecker {
  const memo = new Map<string, boolean>();
  let hits = 0, misses = 0, valid = 0, invalid = 0;

  return {
    async check(domain: string): Promise<boolean> {
      const d = domain.toLowerCase();
      if (memo.has(d)) { hits++; return memo.get(d)!; }

      const cached = await c.query<{ mx_valid: boolean }>(
        `select mx_valid from mx_cache
          where domain = $1 and checked_at > now() - ($2 || ' days')::interval`,
        [d, String(ttlDays)]);

      if (cached.rows[0]) {
        hits++;
        memo.set(d, cached.rows[0].mx_valid);
        cached.rows[0].mx_valid ? valid++ : invalid++;
        return cached.rows[0].mx_valid;
      }

      misses++;
      const ok = await lookup(d);
      ok ? valid++ : invalid++;
      memo.set(d, ok);

      await c.query(
        `insert into mx_cache (domain, mx_valid, checked_at) values ($1,$2,now())
         on conflict (domain) do update
           set mx_valid = excluded.mx_valid, checked_at = excluded.checked_at`,
        [d, ok]);
      return ok;
    },
    stats: () => ({ hits, misses, valid, invalid }),
  };
}

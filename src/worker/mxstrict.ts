import { resolve4, resolveMx } from 'node:dns/promises';

/**
 * Can mail reach this domain? Four answers, not two.
 *
 * THIS IS NOT src/worker/mx.ts, AND THAT IS DELIBERATE.
 *
 * That file is the crawler's, and its lookup returns a boolean:
 *
 *     } catch {
 *       // NXDOMAIN, SERVFAIL, timeout — all mean "we cannot deliver here".
 *       return false;
 *     }
 *
 * Two things are wrong with that, and both lose addresses silently:
 *
 *   A TIMEOUT IS NOT A DEAD DOMAIN. It is a question about the lookup. The
 *   crawler caches it as a definite no, so one bad moment on the network
 *   costs that domain permanently.
 *
 *   NO MX DOES NOT MEAN NO MAIL. RFC 5321 section 5.1: with no MX record,
 *   the A record is used instead. `records.length > 0` throws those away.
 *   In a sample of this project's own data that was about 1.7% of live
 *   domains.
 *
 * Changing the crawler's version would change crawl behaviour and
 * invalidate everything in mx_cache, so it stays as it is. This is the one
 * the resolver tab uses, and the one to trust.
 *
 * 'unknown' is the point of the whole file. It is not written to the
 * database, so the domain is asked again later rather than remembered
 * wrongly.
 */

export type Verdict = 'mx' | 'a' | 'dead' | 'unknown';

export interface MxAnswer {
  verdict: Verdict;
  detail: string;
}

/** Never throws. Every failure is turned into a verdict. */
export async function strictMx(domain: string): Promise<MxAnswer> {
  try {
    const records = await resolveMx(domain);
    const hosts = records
      .map((r) => (r.exchange ?? '').replace(/\.$/, ''))
      .filter((h) => h.length > 0);
    // A single empty exchange is RFC 7505's null MX: the domain is saying
    // out loud that it accepts no mail at all.
    if (records.length > 0 && hosts.length === 0) {
      return { verdict: 'dead', detail: 'null MX — accepts no mail' };
    }
    if (hosts.length > 0) {
      return { verdict: 'mx', detail: hosts.slice(0, 2).join(', ') };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOTFOUND' || code === 'NXDOMAIN') {
      return { verdict: 'dead', detail: 'domain does not exist' };
    }
    // ENODATA means "this domain exists but has no MX" — fall through to
    // the A lookup. Anything else is the resolver, not the domain.
    if (code !== 'ENODATA') {
      return { verdict: 'unknown', detail: code ?? 'no answer from DNS' };
    }
  }

  try {
    await resolve4(domain);
    return { verdict: 'a', detail: 'no MX, but an A record' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOTFOUND' || code === 'NXDOMAIN') {
      return { verdict: 'dead', detail: 'domain does not exist' };
    }
    if (code === 'ENODATA') {
      return { verdict: 'dead', detail: 'no MX and no A record' };
    }
    return { verdict: 'unknown', detail: code ?? 'no answer from DNS' };
  }
}

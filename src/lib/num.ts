/**
 * Numbers from configuration — which is to say, numbers that might not be.
 *
 * WHY THIS FILE EXISTS
 *
 * On 28 Nov the crawler read 1,100 websites and found nothing at all, in
 * milliseconds, reporting success. The cause was a comment:
 *
 *     CRAWL_TIMEOUT_MS=12000        # CLI fetch(timeout=12)
 *
 * systemd's EnvironmentFile treats `#` as a comment only at the START of a
 * line, so the value was "12000        # CLI fetch(timeout=12)" and
 * Number() of that is NaN. It then passed through three separate `??`
 * fallbacks untouched — `??` tests for null and undefined, never NaN — and
 * reached a fetch, which aborted instantly. harvest() caught its own error
 * and returned an empty result. Nothing anywhere said "this is not a
 * number".
 *
 * The same NaN reached a SQL parameter and Postgres finally said so:
 * `invalid input syntax for type bigint: "NaN"`. That error is the only
 * reason any of it was noticed.
 *
 * So: one place that turns configuration into a number, that treats NaN as
 * the broken value it is, and that says so out loud instead of silently
 * going wrong three layers away.
 *
 * No imports, on purpose. This is the kind of thing that must be testable
 * without a database.
 */

/**
 * A usable number, or the fallback.
 *
 * Rejects NaN, Infinity, non-numeric strings, and anything below `min`.
 * `min` defaults to 1 because most of these are counts; pass 0 for things
 * like a delay, where zero is a real answer.
 */
export function safeNum(v: unknown, fallback: number, min = 1): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.floor(n);
}

/** True when a value was supplied and is not usable — worth complaining about. */
export function isBadNum(v: unknown, min = 1): boolean {
  if (v === undefined || v === null || v === '') return false;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  return !Number.isFinite(n) || n < min;
}

/**
 * A number from the environment, with a loud warning when it is unusable.
 *
 * The warning is the point. A missing variable is ordinary and silent; a
 * variable that is present and wrong is a mistake someone made in a config
 * file, and they need to be told which one — at startup, not after a
 * thousand wasted reads.
 */
export function envCount(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (isBadNum(raw, min)) {
    // eslint-disable-next-line no-console
    console.warn(
      `[config] ${name}=${JSON.stringify(raw)} is not a usable number `
      + `(min ${min}) — using ${fallback}. `
      + `A trailing "# comment" is part of the value in systemd EnvironmentFile.`);
  }
  return safeNum(raw, fallback, min);
}

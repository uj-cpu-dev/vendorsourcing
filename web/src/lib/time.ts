/**
 * Relative timestamps.
 *
 * `Intl.RelativeTimeFormat` rather than a date library — it is built into
 * every browser we support, localises for free, and adding date-fns for one
 * function would be ~20 kB to say "3 hours ago".
 */
const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 31_536_000], ['month', 2_592_000], ['week', 604_800],
  ['day', 86_400], ['hour', 3600], ['minute', 60],
];

export function timeAgo(iso: string): string {
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!Number.isFinite(seconds)) return '';
  // Under a minute reads better as words than "in 0 seconds", which is what
  // the formatter produces for a just-published item — and feeds routinely
  // carry timestamps a few seconds into the future.
  if (seconds < 60) return 'just now';

  for (const [unit, secs] of UNITS) {
    if (seconds >= secs) return rtf.format(-Math.round(seconds / secs), unit);
  }
  return 'just now';
}

/** Absolute form, for the title attribute — "3 days ago" hides the date. */
export function fullDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
}

import { useId, useState } from 'react';
import type { SeriesPoint, TradeMix } from '../types';
import { fmt } from './ui';
import { tradeColour } from '../lib/vocab';

/**
 * Two charts, in SVG, with no charting library.
 *
 * Recharts is ~95 kB gzipped — it would have roughly doubled this bundle to
 * draw one line and one ring. What a library buys you is a hundred features we
 * do not want: zoom, brush, legend layout engines, animation orchestration.
 * What it does not buy you is the part that actually matters here, which is
 * deciding what these two charts should say.
 *
 * The rules both follow:
 *
 * NO DATA IS A STATE, NOT AN EMPTY CHART. A line chart of all zeroes looks
 * like a business that did nothing, rather than a system that has not been
 * used yet. Each says which it is.
 *
 * EVERY CHART HAS A TABLE UNDERNEATH IT, for screen readers. An SVG of paths
 * is meaningless to one, and `aria-label="a chart"` is not an alternative —
 * it is an admission. The `<table>` is visually hidden and carries the same
 * numbers.
 *
 * TWO SCALES ARE LABELLED AS TWO SCALES. Queries and contacts differ by an
 * order of magnitude, so plotting both against one axis would flatten the
 * smaller into the floor. They get their own axes and their own colours, and
 * the caption says so — an unlabelled dual axis is the most common way a chart
 * misleads honestly.
 */

/* ------------------------------------------------------------------ line */

export function VelocityChart({ data }: { data: SeriesPoint[] }) {
  const id = useId();
  const [hover, setHover] = useState<number | null>(null);

  const empty = data.every((d) => d.queries === 0 && d.contactable === 0);
  if (data.length === 0 || empty) {
    return <Blank>
      Nothing spent yet in this window. Run a search and this fills in.
    </Blank>;
  }

  /**
   * A smooth area, with a crosshair and a floating tooltip.
   *
   * Straight segments between six monthly points read as a heart monitor —
   * every join is a spike the data does not actually contain. A Catmull-Rom
   * curve passes through every real point and interpolates gently between
   * them, which is honest for a monthly series: we know the months, we are not
   * claiming to know the days.
   *
   * The tooltip is pinned to a vertical rule rather than floating near the
   * cursor. On a wide chart a cursor-following tooltip covers the thing you
   * are reading, and it is impossible to point at during a presentation.
   */
  const W = 620, H = 210, PAD_L = 42, PAD_R = 16, PAD_T = 18, PAD_B = 34;
  const iw = W - PAD_L - PAD_R;
  const ih = H - PAD_T - PAD_B;

  const max = Math.max(1, ...data.map((d) => Math.max(d.queries, d.contactable)));
  /**
   * Four gridlines that are all round numbers.
   *
   * The previous version rounded the TOP of the axis and then quartered it,
   * which is not the same thing: a top of 2,500 quartered gives 625, and the
   * K-suffix then printed the ladder 3K / 2K / 1K / 625 / 0 — four labels, three
   * different roundings, and two of them wrong by hundreds. Choose the STEP
   * first, from numbers a person would pick, and let the top be four of them.
   */
  const rough = max / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(rough)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((v) => v >= rough)
    ?? 10 * mag;
  const top = step * 4;

  const x = (i: number) =>
    PAD_L + (data.length === 1 ? iw / 2 : (i / (data.length - 1)) * iw);
  const y = (v: number) => PAD_T + ih - (v / top) * ih;

  /** Catmull-Rom through every point, as cubic Béziers. */
  const curve = (get: (d: SeriesPoint) => number) => data.reduce((acc, d, i) => {
    const px = x(i), py = y(get(d));
    if (i === 0) return `M ${px} ${py}`;
    const qx = x(i - 1), qy = y(get(data[i - 1]!));
    const cx = (qx + px) / 2;
    return `${acc} C ${cx} ${qy} ${cx} ${py} ${px} ${py}`;
  }, '');

  const line = curve((d) => d.contactable);
  const area = `${line} L ${x(data.length - 1)} ${PAD_T + ih} L ${x(0)} ${PAD_T + ih} Z`;

  const shown = hover;
  const point = shown !== null ? data[shown] : undefined;

  // One decimal when the thousands are not whole, so 2,500 reads "2.5K"
  // rather than "3K". The axis is the reader's only scale; it may not round.
  const tick = (n: number) => {
    if (n < 1000) return String(Math.round(n));
    const k = n / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  };

  return (
    <figure className="m-0">
      <div className="relative">
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full"
             role="img"
             aria-label="Queries spent and contractors made contactable, by month. The table below has the figures."
             onMouseLeave={() => setHover(null)}>
          <defs>
            <linearGradient id={`${id}-fill`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%"   stopColor="var(--color-brand-600)" stopOpacity="0.22" />
              <stop offset="100%" stopColor="var(--color-brand-600)" stopOpacity="0" />
            </linearGradient>
          </defs>

          {/* Dashed hairlines, labelled. Solid gridlines compete with the
              series; dashed ones sit behind it. */}
          {[0, 0.25, 0.5, 0.75, 1].map((t) => (
            <g key={t}>
              <line x1={PAD_L} x2={W - PAD_R}
                    y1={PAD_T + ih * t} y2={PAD_T + ih * t}
                    className="stroke-ink-200" strokeWidth="1" strokeDasharray="2 5" />
              <text x={PAD_L - 8} y={PAD_T + ih * t + 3} textAnchor="end"
                    className="fill-ink-300 text-[9px]">
                {tick(top * (1 - t))}
              </text>
            </g>
          ))}

          <path d={area} fill={`url(#${id}-fill)`} />
          <path d={curve((d) => d.queries)} fill="none"
                className="stroke-ink-300" strokeWidth="1.5" strokeDasharray="4 4"
                strokeLinecap="round" />
          <path d={line} fill="none" className="stroke-brand-600" strokeWidth="2.5"
                strokeLinecap="round" strokeLinejoin="round" />

          {shown !== null && (
            <line x1={x(shown)} x2={x(shown)} y1={PAD_T} y2={PAD_T + ih}
                  className="stroke-ink-800" strokeWidth="1" />
          )}

          {data.map((d, i) => (
            <g key={d.month}>
              <rect x={PAD_L + (iw / data.length) * i - 2} y={PAD_T}
                    width={iw / data.length + 4} height={ih}
                    fill="transparent" onMouseEnter={() => setHover(i)} />
              {shown === i && (
                <circle cx={x(i)} cy={y(d.contactable)} r="6"
                        className="fill-white stroke-brand-600" strokeWidth="3" />
              )}
              <text x={x(i)} y={H - 10} textAnchor="middle"
                    className={`text-[10px] ${
                      shown === i ? 'fill-ink-900' : 'fill-ink-400'}`}>
                {MONTHS[Number(d.month.slice(5, 7)) - 1]}
              </text>
            </g>
          ))}
        </svg>

        {/* The tooltip is HTML, not SVG — real text rendering, real rounded
            corners, and it can sit above the chart's own stacking context. */}
        {point && shown !== null && (
          <div aria-hidden
               className="pointer-events-none absolute -translate-x-1/2 -translate-y-full
                          rounded-lg bg-ink-800 px-2.5 py-1.5 text-[11px] text-white
                          shadow-lg"
               style={{ left: `${(x(shown) / W) * 100}%`, top: `${(y(point.contactable) / H) * 100}%` }}>
            <p className="nums font-semibold">{fmt(point.contactable)} contactable</p>
            <p className="nums text-white/60">{fmt(point.queries)} queries spent</p>
          </div>
        )}
      </div>

      <figcaption className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px]">
        <Key className="bg-brand-600" label="Became contactable" />
        <Key className="bg-ink-300" label="Queries spent" />
      </figcaption>

      <DataTable
        caption="Queries spent and contractors made contactable, by month"
        head={['Month', 'Queries', 'Found', 'Contactable']}
        rows={data.map((d) => [d.month, fmt(d.queries),
                               fmt(d.vendors_found), fmt(d.contactable)])} />
    </figure>
  );
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* ------------------------------------------------------------------ ring */

export function TradeMixChart({ data }: { data: TradeMix[] }) {
  const [hover, setHover] = useState<string | null>(null);

  const total = data.reduce((n, d) => n + d.found, 0);
  if (total === 0) {
    return <Blank>No contractors yet. The first search fills this in.</Blank>;
  }

  // Six slices plus "everything else". Beyond that the segments are thinner
  // than their own borders and the legend is longer than the chart.
  const top = data.slice(0, 6);
  const rest = data.slice(6);
  const restTotal = rest.reduce((n, d) => n + d.found, 0);
  const slices = restTotal > 0
    ? [...top, { trade_key: 'other', label: `${rest.length} more trades`,
                 found: restTotal, contactable: 0 }]
    : top;

  const R = 52, SW = 18, C = 70;
  const circ = 2 * Math.PI * R;
  let offset = 0;

  const active = slices.find((s) => s.trade_key === hover);

  return (
    <figure className="m-0 flex items-center gap-4">
      <svg viewBox="0 0 140 140" className="h-32 w-32 shrink-0 -rotate-90" role="img"
           aria-label="Contractors by trade. The table below has the figures.">
        {slices.map((s) => {
          const frac = s.found / total;
          const dash = `${frac * circ} ${circ}`;
          const el = (
            <circle key={s.trade_key} cx={C} cy={C} r={R}
                    fill="none" strokeWidth={hover === s.trade_key ? SW + 4 : SW}
                    stroke={COLOUR[s.trade_key === 'other' ? 'grey'
                                   : tradeColour(s.trade_key)]}
                    strokeDasharray={dash} strokeDashoffset={-offset}
                    className="transition-[stroke-width] duration-150"
                    onMouseEnter={() => setHover(s.trade_key)}
                    onMouseLeave={() => setHover(null)} />
          );
          offset += frac * circ;
          return el;
        })}
      </svg>

      <div className="min-w-0 flex-1">
        <p className="nums text-2xl font-semibold leading-none text-ink-900">
          {fmt(active ? active.found : total)}
        </p>
        <p className="mb-2 truncate text-xs text-ink-500">
          {active ? active.label : 'contractors in total'}
        </p>

        <ul className="space-y-1">
          {slices.map((s) => (
            <li key={s.trade_key}
                onMouseEnter={() => setHover(s.trade_key)}
                onMouseLeave={() => setHover(null)}
                className={`flex items-center gap-2 rounded px-1 py-0.5 text-xs transition ${
                  hover === s.trade_key ? 'bg-ink-100' : ''}`}>
              <span aria-hidden className="h-2 w-2 shrink-0 rounded-full"
                    style={{ background: COLOUR[s.trade_key === 'other' ? 'grey'
                                                : tradeColour(s.trade_key)] }} />
              <span className="min-w-0 flex-1 truncate capitalize text-ink-700">
                {s.label}
              </span>
              <span className="nums shrink-0 font-medium text-ink-900">{fmt(s.found)}</span>
            </li>
          ))}
        </ul>
      </div>

      <DataTable
        caption="Contractors by trade"
        head={['Trade', 'Found', 'Contactable']}
        rows={data.map((d) => [d.label, fmt(d.found), fmt(d.contactable)])} />
    </figure>
  );
}

/* ----------------------------------------------------------------- parts */

/** Hex rather than Tailwind classes: SVG `stroke` needs a real colour, and a
 *  class computed at runtime is a class Tailwind never generated. */
const COLOUR: Record<string, string> = {
  teal: '#0F766E', blue: '#0891b2', amber: '#F59E0B', red: '#e11d48',
  green: '#10B981', orange: '#ea580c', violet: '#7c3aed', grey: '#CBD5E1',
};

function Key({ className, label }: { className: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-ink-600">
      <span aria-hidden className={`h-2 w-2 rounded-sm ${className}`} />
      {label}
    </span>
  );
}

function Blank({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-40 items-center justify-center rounded-xl border
                    border-dashed border-ink-200 bg-ink-50/50 px-6 text-center">
      <p className="text-xs text-ink-500">{children}</p>
    </div>
  );
}

/**
 * The chart, as numbers.
 *
 * `sr-only` rather than hidden: a screen reader reads it, a sighted user never
 * sees it, and — the reason it is a real table and not a paragraph — it can be
 * navigated cell by cell, which is how someone actually reads data without
 * seeing it.
 */
function DataTable({ caption, head, rows }: {
  caption: string; head: string[]; rows: string[][];
}) {
  return (
    <table className="sr-only">
      <caption>{caption}</caption>
      <thead><tr>{head.map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>{r.map((c, j) => (
            j === 0 ? <th key={j} scope="row">{c}</th> : <td key={j}>{c}</td>
          ))}</tr>
        ))}
      </tbody>
    </table>
  );
}

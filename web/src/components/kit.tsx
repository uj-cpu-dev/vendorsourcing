import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDownRight, ArrowRight, ArrowUpRight, Minus, MoreHorizontal } from 'lucide-react';

/**
 * The component kit.
 *
 * Every screen builds from these. The rule that makes a design system worth
 * having is that a one-off style is a bug: the moment a page hand-rolls a card
 * because the shared one was "almost right", the system stops describing the
 * product and starts describing its own history.
 *
 * So each component here takes the variations it actually needs as props, and
 * anything genuinely new gets added HERE rather than inline.
 */

/* ======================================================================== */
/* Numbers                                                                   */
/* ======================================================================== */

export const fmt = (n: number | string | null | undefined) =>
  n === null || n === undefined || (typeof n === 'number' && !Number.isFinite(n))
    ? '—'
    : Number(n).toLocaleString('en-US');

/**
 * A number that counts up on first sight.
 *
 * Deliberately short — 600ms — and eased out, so it registers as "this
 * arrived" rather than as a slot machine. Skipped entirely under
 * prefers-reduced-motion, where it would be an animation with no purpose,
 * and skipped for values under 10, where counting to 7 is silly.
 */
export function CountUp({ value, className = '' }: {
  value: number | null; className?: string;
}) {
  const [shown, setShown] = useState(value ?? 0);
  const from = useRef(0);

  useEffect(() => {
    if (value === null) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce || value < 10) { setShown(value); from.current = value; return; }

    const start = performance.now();
    const a = from.current;
    const b = value;
    let raf = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / 600);
      // easeOutCubic: fast first, settles gently. A linear count reads as a
      // progress bar; this reads as a value arriving.
      const e = 1 - Math.pow(1 - t, 3);
      setShown(Math.round(a + (b - a) * e));
      if (t < 1) raf = requestAnimationFrame(tick);
      else from.current = b;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);

  return <span className={`nums ${className}`}>{value === null ? '—' : fmt(shown)}</span>;
}

/* ======================================================================== */
/* StatCard                                                                  */
/* ======================================================================== */

export type Tone = 'brand' | 'ok' | 'warn' | 'bad' | 'neutral';

const TONE_CHIP: Record<Tone, string> = {
  brand:   'bg-brand-50 text-brand-600',
  ok:      'bg-ok-50 text-ok-700',
  warn:    'bg-warn-50 text-warn-700',
  bad:     'bg-bad-50 text-bad-700',
  neutral: 'bg-ink-100 text-ink-600',
};
const TONE_FILL: Record<Tone, string> = {
  brand: 'bg-brand-600', ok: 'bg-ok-500', warn: 'bg-warn-500',
  bad: 'bg-bad-500', neutral: 'bg-ink-400',
};

/**
 * Pastel card surfaces.
 *
 * A tinted card with a saturated icon disc is the pattern every finance
 * dashboard on Dribbble uses, and it works for a reason: the tint separates
 * the cards from each other at a glance without any of them shouting, which
 * is what a solid fill does.
 *
 * FOUR, not three. I wrote "three, no more — a fourth stops being a set and
 * starts being a rainbow" when Overview was the only screen using these. It
 * is not any more: Sourcing's cost summary is a four-up row, and forcing four
 * tiles through three tints means two of them match, which reads as an
 * accident rather than a decision. Four is the cap; a fifth would need a
 * reason nobody has yet.
 *
 * The tint is decorative. Tone still carries the MEANING (warn when the
 * budget is low), so a card can be mint and amber-toned at once and the
 * warning still reads.
 */
export type Tint = 'amber' | 'rose' | 'mint' | 'sky';

/**
 * The card surface: a wash and a border a shade deeper than it.
 *
 * REAL CSS CLASSES, not hex and not Tailwind arbitrary values. These were the
 * last eight literal colours in the codebase, and literals are the one thing a
 * theme cannot reach: every other colour utility compiles to
 * `var(--color-*)`, so re-defining the variables under `[data-theme]` re-skins
 * the whole product for free. Eight hard-coded values would have been eight
 * holes in that.
 *
 * The first attempt used `bg-[var(--tint-mint-bg)]`, and Tailwind's scanner
 * did not emit a utility for it — the built stylesheet had the variables and
 * no rules using them, so every tinted card rendered transparent. Verified by
 * grepping the compiled CSS rather than by looking at the page, which is the
 * only way that class of failure shows up before a deploy. Plain classes in
 * index.css cannot be missed by a scanner at all.
 *
 * Defined for both themes in index.css.
 */
export const TINT_CARD: Record<Tint, string> = {
  amber: 'tint-amber', rose: 'tint-rose', mint: 'tint-mint', sky: 'tint-sky',
};

/** The icon disc: the saturated version of the same hue. This is the detail
 *  that separates "a tinted panel" from "a card with an icon in the corner". */
export const TINT_DISC: Record<Tint, string> = {
  amber: 'tint-amber-disc', rose: 'tint-rose-disc',
  mint: 'tint-mint-disc',   sky: 'tint-sky-disc',
};

/** The house order. Walk it when a row needs N distinct tints, so every
 *  four-up row in the product colours itself the same way round. */
export const TINT_ORDER: Tint[] = ['mint', 'amber', 'rose', 'sky'];

export function StatCard({
  icon, title, subtitle, value, tone = 'brand', filled = false, tint,
  progress, trend, sparkline, footer, menu,
}: {
  icon: ReactNode;
  /** The thing being measured. Bold, above the number. */
  title: string;
  /** What it means, in a phrase. The reference's cards all carry one and it
   *  is most of why they read as considered rather than as tiles. */
  subtitle?: string;
  value: number | null;
  tone?: Tone;
  /** Solid brand fill. Exactly one card per row, or the emphasis is spent. */
  filled?: boolean;
  /** Pastel surface with a saturated icon disc. Decorative; `tone` still
   *  carries meaning. Ignored when `filled`. */
  tint?: Tint;
  progress?: number;
  trend?: number | null;
  sparkline?: number[];
  /** The footer row: a label and an action. Separated by a hairline, which is
   *  what turns a tile into an object with a front and a bottom. */
  footer?: { label: string; onClick: () => void };
  /** Overflow menu. Omit it rather than rendering a dead ⋯. */
  menu?: ReactNode;
}) {
  const dark = filled;
  const pastel = !dark && tint ? TINT_CARD[tint] : null;

  return (
    <div className={`flex flex-col overflow-hidden rounded-2xl border
                     transition-all duration-150 hover:-translate-y-0.5 ${
      dark
        ? 'border-transparent bg-gradient-to-br from-brand-600 to-brand-700 text-white '
          + 'shadow-[0_1px_3px_rgba(15,118,110,0.3),0_8px_24px_-8px_rgba(15,118,110,0.4)] '
          + 'hover:shadow-[0_2px_4px_rgba(15,118,110,0.3),0_16px_32px_-12px_rgba(15,118,110,0.5)]'
        : pastel
          ? `${pastel} hover:shadow-[0_8px_24px_-10px_rgba(17,24,39,0.18)]`
          : 'card card-interactive'}`}>

      <div className="flex-1 p-5">
        <div className="flex items-start gap-3">
          {/* A circular disc on the pastel cards, a rounded square elsewhere.
              The circle is what separates "a tinted panel" from "a card with
              an icon in the corner" — it is the single detail doing the most
              work in the reference. */}
          <span aria-hidden
                className={`flex h-11 w-11 shrink-0 items-center justify-center ${
                  pastel ? `rounded-full text-white ${TINT_DISC[tint!]}`
                  : dark ? 'rounded-xl bg-white/15 text-white'
                  : `rounded-xl ${TONE_CHIP[tone]}`}`}>
            {icon}
          </span>
          <div className="min-w-0 flex-1" />
          {menu && <div className="shrink-0">{menu}</div>}
        </div>

        <p className={`mt-4 truncate text-[14px] ${
          dark ? 'text-white/70' : 'text-ink-500'}`}>
          {title}
        </p>

        <div className="mt-1.5 flex items-end gap-2.5">
          <p className={`text-[30px] font-bold leading-none tracking-[-0.03em] ${
            dark ? 'text-white' : 'text-ink-900'}`}>
            <CountUp value={value} />
          </p>
          {trend !== undefined && <Trend value={trend} dark={dark} />}
        </div>

        {subtitle && (
          <p className={`mt-2 truncate text-[12px] ${
            dark ? 'text-white/60' : 'text-ink-400'}`}>
            {subtitle}
          </p>
        )}

        {progress !== undefined && (
          <ProgressBar value={progress} tone={tone} dark={dark} className="mt-4" />
        )}

        {sparkline && sparkline.length >= 3 && (
          <Sparkline data={sparkline} tone={tone} dark={dark} className="mt-4" />
        )}
      </div>

      {footer && (
        <button onClick={footer.onClick}
                className={`group flex items-center gap-2 border-t px-5 py-3 text-[13px]
                            font-medium transition-colors duration-150 ${
          dark
            ? 'border-white/15 text-white/80 hover:bg-white/10 hover:text-white'
            : pastel
              ? 'border-black/5 text-ink-600 hover:bg-black/[0.03] hover:text-ink-900'
              : 'border-ink-100 text-ink-500 hover:bg-ink-50 hover:text-ink-900'}`}>
          {footer.label}
          <ArrowRight size={14} aria-hidden
                      className="ml-auto shrink-0 transition-transform duration-150
                                 group-hover:translate-x-0.5" />
        </button>
      )}
    </div>
  );
}

/** The ⋯ button. Rendered only where it does something. */
export function CardMenu({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button onClick={onClick} aria-label={label}
            className="rounded-lg p-1 text-current opacity-40 transition
                       hover:bg-ink-100 hover:opacity-100">
      <MoreHorizontal size={16} aria-hidden />
    </button>
  );
}

/**
 * The trend indicator.
 *
 * `null` renders "no comparison" rather than 0%. Those are different claims,
 * and showing 0% for "we have no previous month to compare against" is the
 * kind of small lie that erodes trust in every other number on the page.
 */
function Trend({ value, dark }: {
  value: number | null | undefined; dark?: boolean;
}) {
  if (value === null || value === undefined) {
    return (
      <span className={`mb-0.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5
                        text-[11px] font-medium ${
        dark ? 'bg-white/15 text-white/70' : 'bg-ink-100 text-ink-400'}`}>
        <Minus size={11} aria-hidden /> no change
      </span>
    );
  }
  const up = value >= 0;
  return (
    <span className={`mb-0.5 inline-flex items-center gap-0.5 rounded-full px-2 py-0.5
                      text-[11px] font-semibold ${
      dark ? 'bg-white/15 text-white'
           : up ? 'bg-ok-50 text-ok-700' : 'bg-bad-50 text-bad-700'}`}>
      {up ? <ArrowUpRight size={11} aria-hidden /> : <ArrowDownRight size={11} aria-hidden />}
      {Math.abs(Math.round(value))}%
    </span>
  );
}

/* ======================================================================== */
/* ChartCard                                                                 */
/* ======================================================================== */

export function ChartCard({ title, subtitle, actions, children, className = '' }: {
  title: string; subtitle?: string; actions?: ReactNode;
  children: ReactNode; className?: string;
}) {
  return (
    <section className={`card flex flex-col p-6 ${className}`}>
      <header className="flex items-start gap-4">
        {/* `card-muted` / `card-ink` are inert in the default theme and are
            what lets an inverted card (the lime hero in Neon) flip its own
            text without the component knowing a theme exists. */}
        <div className="min-w-0">
          <h2 className="card-muted text-[12px] font-semibold uppercase
                         tracking-[0.05em] text-ink-500">
            {title}
          </h2>
          {subtitle && (
            <p className="card-ink mt-1 truncate text-[14px] text-ink-900">{subtitle}</p>
          )}
        </div>
        {actions && <div className="ml-auto shrink-0">{actions}</div>}
      </header>
      <div className="mt-5 flex-1">{children}</div>
    </section>
  );
}

/* ======================================================================== */
/* StatusBadge                                                               */
/* ======================================================================== */

export function StatusBadge({ tone, label, pulse }: {
  tone: Tone; label: string;
  /** For live states only. A pulsing dot on a static status is a lie about
   *  activity. */
  pulse?: boolean;
}) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1
                      text-[12px] font-medium ${TONE_CHIP[tone]}`}>
      <span aria-hidden className="relative flex h-1.5 w-1.5">
        {pulse && (
          <span className={`absolute inline-flex h-full w-full rounded-full opacity-60
                            motion-safe:animate-ping ${TONE_FILL[tone]}`} />
        )}
        <span className={`relative inline-flex h-1.5 w-1.5 rounded-full ${TONE_FILL[tone]}`} />
      </span>
      {label}
    </span>
  );
}

/* ======================================================================== */
/* ProgressBar                                                               */
/* ======================================================================== */

export function ProgressBar({ value, tone = 'brand', className = '', segments, dark }: {
  value: number; tone?: Tone; className?: string; dark?: boolean;
  /** Draw as N discrete cells rather than a continuous fill. Reads as a
   *  gauge, and makes a small remainder visible where a sliver would not be. */
  segments?: number;
}) {
  const pct = Math.max(0, Math.min(100, value));

  if (segments) {
    return (
      <div className={`flex gap-1 ${className}`} role="img"
           aria-label={`${Math.round(pct)} percent`}>
        {Array.from({ length: segments }, (_, i) => (
          <span key={i} aria-hidden
                className={`h-1 flex-1 rounded-full transition-colors duration-500 ${
                  (i / segments) * 100 < pct
                    ? (dark ? 'bg-white' : TONE_FILL[tone])
                    : (dark ? 'bg-white/20' : 'bg-ink-100')}`} />
        ))}
      </div>
    );
  }

  return (
    <div className={`h-1.5 w-full overflow-hidden rounded-full ${className} ${
           dark ? 'bg-white/20' : 'bg-ink-100'}`}
         role="img" aria-label={`${Math.round(pct)} percent`}>
      <div className={`h-full rounded-full transition-[width] duration-700 ${
             dark ? 'bg-white' : TONE_FILL[tone]}`}
           style={{ width: `${Math.max(2, pct)}%` }} />
    </div>
  );
}

/* ======================================================================== */
/* Sparkline                                                                 */
/* ======================================================================== */

export function Sparkline({ data, tone = 'brand', className = '', dark }: {
  data: number[]; tone?: Tone; className?: string; dark?: boolean;
}) {
  if (data.length < 3) return null;
  const max = Math.max(1, ...data);
  const W = 100, H = 20;
  const pts = data.map((v, i) => [
    (i / (data.length - 1)) * W,
    H - (v / max) * H,
  ] as const);

  // Catmull-Rom to Bézier: a smooth curve through every point, rather than
  // the straight segments that make six months of data look like a heart
  // monitor.
  const d = pts.reduce((acc, p, i) => {
    if (i === 0) return `M ${p[0]} ${p[1]}`;
    const prev = pts[i - 1]!;
    const cx = (prev[0] + p[0]) / 2;
    return `${acc} C ${cx} ${prev[1]} ${cx} ${p[1]} ${p[0]} ${p[1]}`;
  }, '');

  const stroke = dark ? 'stroke-white'
    : { brand: 'stroke-brand-600', ok: 'stroke-ok-500',
        warn: 'stroke-warn-500', bad: 'stroke-bad-500',
        neutral: 'stroke-ink-400' }[tone];

  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden
         className={`h-5 w-full ${className}`}>
      <path d={d} fill="none" className={stroke} strokeWidth="1.5"
            strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/* ======================================================================== */
/* EmptyState                                                                */
/* ======================================================================== */

/**
 * Never a bare "0".
 *
 * An empty panel should say what would put something in it. "Nothing yet" is
 * a dead end; "Mark a contractor as emailed and it shows up here" is an
 * instruction, and it costs the same number of pixels.
 */
export function EmptyState({ icon, title, body, action }: {
  icon?: ReactNode; title: string; body: string; action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-10 text-center">
      {icon && (
        <span aria-hidden
              className="mb-3 flex h-11 w-11 items-center justify-center rounded-full
                         bg-ink-100 text-ink-400">
          {icon}
        </span>
      )}
      <p className="text-[14px] font-semibold text-ink-900">{title}</p>
      <p className="mt-1 max-w-[36ch] text-[13px] leading-relaxed text-ink-500">{body}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/* ======================================================================== */
/* Skeleton                                                                  */
/* ======================================================================== */

/** Shape of the thing that is coming, not a spinner. A spinner says "wait";
 *  a skeleton says "this is what you are waiting for". */
export function Skeleton({ className = '' }: { className?: string }) {
  return (
    <div aria-hidden
         className={`animate-pulse rounded-lg bg-ink-100 ${className}`} />
  );
}

export function StatCardSkeleton() {
  return (
    <div className="card p-6">
      <Skeleton className="h-10 w-10 rounded-full" />
      <Skeleton className="mt-4 h-9 w-24" />
      <Skeleton className="mt-3 h-3 w-20" />
      <Skeleton className="mt-3 h-1 w-full" />
    </div>
  );
}

/* ======================================================================== */
/* RangePicker                                                               */
/* ======================================================================== */

/**
 * Week / Month / Year, as radios rather than tabs.
 *
 * A segmented tab group says "these are different views". A radio row says
 * "these are settings of one view", which is what a time range is — and the
 * visible dot makes the current choice readable from across a room, which a
 * subtly-filled tab is not. That matters when someone is presenting.
 *
 * A real `<fieldset>` with real `<input type=radio>` underneath, so arrow keys
 * move between options the way a keyboard user expects.
 */
export function RangePicker<T extends string | number>({
  value, onChange, options, label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
  label: string;
}) {
  return (
    <fieldset className="flex items-center gap-4">
      <legend className="sr-only">{label}</legend>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <label key={String(o.value)}
                 className={`range-opt inline-flex cursor-pointer items-center gap-1.5
                             text-[13px] transition-colors duration-150 ${
                   on ? 'range-on font-medium text-ink-900'
                      : 'text-ink-500 hover:text-ink-800'}`}>
            <input type="radio" checked={on} onChange={() => onChange(o.value)}
                   name={label} className="peer sr-only" />
            <span aria-hidden
                  className={`flex h-4 w-4 items-center justify-center rounded-full border-2
                              transition-colors duration-150
                              peer-focus-visible:ring-2 peer-focus-visible:ring-brand-600
                              peer-focus-visible:ring-offset-2 ${
                    on ? 'border-brand-600' : 'border-ink-300'}`}>
              {on && <span className="h-1.5 w-1.5 rounded-full bg-brand-600" />}
            </span>
            {o.label}
          </label>
        );
      })}
    </fieldset>
  );
}

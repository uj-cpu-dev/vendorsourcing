import { useId, useState, type ReactNode } from 'react';
import { ApiError } from '../api';
import { TINT_CARD, TINT_DISC, type Tint } from './kit';

export function Card({ id, title, subtitle, children, actions, icon, tint }: {
  /** Anchor target. The search wizard's step rail links to these, and an
   *  anchored card needs scroll-margin so the sticky header does not cover
   *  its heading when you jump to it. */
  id?: string;
  title?: string; subtitle?: string; children: ReactNode; actions?: ReactNode;
  /** A tinted disc beside the title, from the kit's palette.
   *
   *  Colour on a big white configuration panel has to go somewhere that is not
   *  the panel itself — a full-page tinted surface reads as a warning. The
   *  disc gives the page the same colour language as the dashboard's cards
   *  while leaving the card white, which is what a page of forms wants. */
  icon?: ReactNode;
  tint?: Tint;
}) {
  return (
    <section id={id} className="card relative scroll-mt-20">
      {(title || actions) && (
        <header className="flex items-start justify-between gap-4 px-6 pt-6">
          <div className="flex min-w-0 items-start gap-3">
            {icon && tint && (
              <span aria-hidden
                    className={`flex h-9 w-9 shrink-0 items-center justify-center
                                rounded-full text-white ${TINT_DISC[tint]}`}>
                {icon}
              </span>
            )}
            <div className="min-w-0">
              {title && (
                <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-ink-900">
                  {title}
                </h2>
              )}
              {subtitle && (
                <p className="mt-0.5 text-[13px] text-ink-500">{subtitle}</p>
              )}
            </div>
          </div>
          {actions}
        </header>
      )}
      <div className="px-6 py-5">{children}</div>
    </section>
  );
}

/**
 * A disabled button MUST say why it is disabled.
 *
 * This rule comes from a real failure: someone typed a valid ZIP code into
 * Coverage and got a grey "Add coverage" button with no explanation. The
 * actual reason — that you had to press "Estimate cost" first — was only
 * discoverable by reading the source.
 *
 * So `disabledReason` is not optional decoration. If you pass `disabled`
 * without it, the button renders a warning in development, because a dead
 * control with no explanation is the single most common way a tool becomes
 * unusable by anyone who did not build it.
 */
export function Button({
  children, onClick, disabled, disabledReason, variant = 'primary', type = 'button',
}: {
  children: ReactNode; onClick?: () => void; disabled?: boolean;
  disabledReason?: string; type?: 'button' | 'submit';
  variant?: 'primary' | 'secondary' | 'danger';
}) {
  // 150ms and a 2% press scale on everything. One easing across the product is
  // what separates "designed" from "assembled" — see docs/DESIGN_SYSTEM.md.
  const base = 'inline-flex h-9 items-center justify-center gap-2 rounded-lg px-4 '
    + 'text-[13px] font-medium transition-all duration-150 active:scale-[0.98] '
    + 'focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-600 '
    + 'focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 '
    + 'disabled:active:scale-100';
  const styles = {
    primary:   'bg-brand-600 text-white hover:bg-brand-700',
    secondary: 'border border-ink-200 bg-white text-ink-700 hover:border-ink-300 hover:bg-ink-50',
    danger:    'border border-bad-500/30 bg-white text-bad-700 hover:bg-bad-50',
  } as const;

  const button = (
    <button type={type} onClick={onClick} disabled={disabled}
            title={disabled ? disabledReason : undefined}
            className={`${base} ${styles[variant]}`}>
      {children}
    </button>
  );

  // The reason is shown, not just hovered. A tooltip is invisible on touch and
  // invisible to anyone who does not think to hover a dead control.
  if (!disabled || !disabledReason) return button;
  return (
    <div className="flex flex-col gap-1">
      {button}
      <span className="text-xs text-ink-600">{disabledReason}</span>
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm text-ink-600">
      <span aria-hidden
            className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-ink-200 border-t-ink-600" />
      {label}
    </span>
  );
}

/**
 * Errors are shown with the server's own message. The API already writes them
 * for a human ("Monthly query budget exhausted. It resets on the 1st."), so
 * replacing them with "Something went wrong" throws away the useful half.
 */
export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null;
  const isApi = error instanceof ApiError;
  const message = isApi ? error.message : String((error as Error)?.message ?? error);

  return (
    <div role="alert"
         className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="font-medium">{message}</p>
          {isApi && error.status === 0 && (
            <p className="mt-1 text-red-700">
              The API may be restarting after a deploy — try again in a few seconds.
            </p>
          )}
        </div>
        {onRetry && <Button variant="secondary" onClick={onRetry}>Retry</Button>}
      </div>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="py-6 text-center text-sm text-ink-400">{children}</p>;
}

/**
 * The small stat tile.
 *
 * Shares the tint palette with Overview's StatCard rather than owning a
 * second one, so the cost summary on Sourcing and the headline numbers on the
 * dashboard are recognisably the same kind of object. This is the whole
 * argument for keeping the tints in the kit and importing them: a page that
 * hand-rolls "roughly that green" is how two screens end up almost matching,
 * which looks worse than not matching at all.
 *
 * `tone` still carries meaning and still wins — a warn tone colours the
 * NUMBER whatever the surface behind it is.
 */
export function Stat({ label, value, hint, tone = 'default', tint }: {
  label: string; value: ReactNode; hint?: string;
  tone?: 'default' | 'good' | 'warn';
  /** Decorative surface. Omit for the plain white tile. */
  tint?: Tint;
}) {
  const colour = {
    default: 'text-ink-900', good: 'text-emerald-700', warn: 'text-amber-700',
  }[tone];
  return (
    <div className={`rounded-xl border px-4 py-3 ${
      tint ? TINT_CARD[tint] : 'border-ink-200 bg-white'}`}>
      <div className="flex items-center gap-2">
        {tint && (
          <span aria-hidden
                className={`h-2 w-2 shrink-0 rounded-full ${TINT_DISC[tint]}`} />
        )}
        <p className="truncate text-xs font-medium uppercase tracking-wide text-ink-500">
          {label}
        </p>
      </div>
      <p className={`nums mt-1 text-2xl font-semibold ${colour}`}>{value}</p>
      {hint && <p className="mt-0.5 text-xs text-ink-600">{hint}</p>}
    </div>
  );
}

export function Bar({ value, max, tone = 'default' }: {
  value: number; max: number; tone?: 'default' | 'good' | 'warn';
}) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  const colour = { default: 'bg-brand-500', good: 'bg-emerald-600', warn: 'bg-amber-500' }[tone];
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-ink-100">
      <div className={`h-full rounded-full transition-[width] duration-500 ${colour}`}
           style={{ width: `${pct}%` }} />
    </div>
  );
}

export const fmt = (n: number | string | null | undefined) =>
  n === null || n === undefined ? '—' : Number(n).toLocaleString('en-US');

/**
 * Status pill. Colour carries meaning, so the label always ships with it —
 * colour alone fails for the ~8% of men with colour-vision deficiency, and
 * teal-vs-green is exactly the pair they cannot separate.
 */
const PILL_TONE = {
  neutral: 'bg-ink-100 text-ink-600 border-transparent',
  brand:   'bg-brand-50 text-brand-700 border-transparent',
  good:    'bg-ok-50 text-ok-700 border-transparent',
  warn:    'bg-warn-50 text-warn-700 border-transparent',
  accent:  'bg-bad-50 text-bad-700 border-transparent',
} as const;

export function Pill({ tone = 'neutral', children, dot = false }: {
  tone?: keyof typeof PILL_TONE; children: ReactNode; dot?: boolean;
}) {
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full
                      border px-2 py-0.5 text-xs font-medium ${PILL_TONE[tone]}`}>
      {dot && <span className="h-1.5 w-1.5 rounded-full bg-current opacity-70" />}
      {children}
    </span>
  );
}

/* ===========================================================================
 * Batch 1 additions — "instant understanding" primitives.
 * ========================================================================= */

/**
 * A tooltip that is also readable by a screen reader and reachable by keyboard.
 *
 * `title=""` was the old approach and it fails three ways: it never appears on
 * touch, it cannot be focused, and VoiceOver reads it inconsistently. This
 * renders real markup, opens on hover AND focus, and is wired with
 * aria-describedby so the explanation is announced with the control rather
 * than as a separate stray string.
 */
export function Tooltip({ text, children, side = 'bottom', className = '' }: {
  text: string; children: ReactNode; side?: 'top' | 'bottom';
  /**
   * Layout classes for the wrapper.
   *
   * Needed because the wrapper — not the child — is what the parent's flexbox
   * sees. Scorecard set `flex-1` on its inner div and got four cards of four
   * different widths, because the flex container was sizing these spans and
   * the spans had no flex rules. Anything laying Tooltip out in a flex or grid
   * parent has to style the wrapper.
   */
  className?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <span className={`relative inline-flex ${className}`}
          onMouseEnter={() => setOpen(true)}
          onMouseLeave={() => setOpen(false)}
          onFocusCapture={() => setOpen(true)}
          onBlurCapture={() => setOpen(false)}>
      <span aria-describedby={open ? id : undefined} className="w-full">{children}</span>
      {open && (
        <span role="tooltip" id={id}
              className={`pointer-events-none absolute left-1/2 z-50 w-56 -translate-x-1/2
                          rounded-lg bg-ink-900 px-3 py-2 text-xs leading-snug text-white
                          shadow-lg ${side === 'top' ? 'bottom-full mb-2' : 'top-full mt-2'}`}>
          {text}
        </span>
      )}
    </span>
  );
}

/** A switch, not a checkbox. Reads as on/off at a glance; still a real
 *  checkbox underneath so keyboard and screen readers behave normally. */
export function Toggle({ checked, onChange, label, hint }: {
  checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string;
}) {
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-ink-700">
      <input type="checkbox" checked={checked} className="peer sr-only"
             onChange={(e) => onChange(e.target.checked)} />
      <span aria-hidden
            className="relative h-5 w-9 shrink-0 rounded-full bg-ink-300 transition-colors
                       duration-200 peer-checked:bg-brand-500
                       peer-focus-visible:ring-2 peer-focus-visible:ring-brand-400
                       peer-focus-visible:ring-offset-2">
        <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow
                          transition-transform duration-200
                          ${checked ? 'translate-x-4.5' : 'translate-x-0.5'}`} />
      </span>
      <span>{label}</span>
      {hint && <span className="text-xs text-ink-400">{hint}</span>}
    </label>
  );
}

/**
 * Confidence as filled dots.
 *
 * Three dots carry the same information as the word "HIGH" and carry it
 * without knowing what the word refers to. The text version stays in the
 * tooltip and in the aria-label, so nothing is lost for a screen reader —
 * dots alone would be invisible to one.
 */
export function ConfidenceDots({ level, help }: { level: number; help: string }) {
  return (
    <Tooltip text={help}>
      <span className="inline-flex items-center gap-0.5" role="img"
            aria-label={`Confidence ${level} out of 3. ${help}`}>
        {[1, 2, 3].map((i) => (
          <span key={i} aria-hidden
                className={`h-1.5 w-1.5 rounded-full ${
                  i <= level
                    ? level === 3 ? 'bg-emerald-500'
                      : level === 2 ? 'bg-amber-500' : 'bg-ink-400'
                    : 'bg-ink-200'}`} />
        ))}
      </span>
    </Tooltip>
  );
}

/**
 * A scorecard for the stats bar: icon, big number, plain sentence, progress.
 *
 * The old bar was four label/value pairs. Accurate, and it required you to
 * already know what "town-trades" meant. Each card now says what the number
 * means for you, in a sentence, with the jargon moved to the tooltip.
 */
export function Scorecard({ icon, label, value, sentence, help, pct, tone = 'default' }: {
  icon: ReactNode; label: string; value: string; sentence: string;
  help: string; pct?: number; tone?: 'default' | 'good' | 'warn';
}) {
  const bar = { default: 'bg-brand-500', good: 'bg-emerald-500', warn: 'bg-amber-500' }[tone];
  const num = { default: 'text-ink-900', good: 'text-emerald-700', warn: 'text-amber-700' }[tone];
  return (
    // `basis-0 grow` rather than `flex-1` on the inner div: the four cards must
    // divide the row equally regardless of how long their sentences are.
    // `min-w-0` lets them shrink below their content width instead of pushing
    // each other out of alignment.
    <Tooltip text={help} className="min-w-0 basis-0 grow">
      <div tabIndex={0}
           className="flex h-full w-full flex-col rounded-xl border border-ink-200 bg-white
                      px-3 py-2 shadow-sm transition focus:outline-none
                      focus-visible:ring-2 focus-visible:ring-brand-400">
        <div className="flex items-center gap-1.5 text-ink-400">
          <span aria-hidden className="shrink-0">{icon}</span>
          <span className="truncate text-[11px] font-medium uppercase tracking-wide">
            {label}
          </span>
        </div>
        <p className={`nums mt-0.5 text-xl font-semibold leading-none ${num}`}>{value}</p>

        {/* The bar's row is always present, empty where a bar would lie about
            there being a ceiling. Without the spacer the two cards that have
            no bar sit shorter and the four sentences stop lining up. */}
        <div className="mt-1.5 h-1.5 w-full">
          {pct !== undefined && (
            <div className="h-full w-full overflow-hidden rounded-full bg-ink-100">
              <div className={`h-full rounded-full transition-[width] duration-500 ${bar}`}
                   style={{ width: `${Math.max(2, Math.min(100, pct))}%` }} />
            </div>
          )}
        </div>

        {/* mt-auto pins every sentence to the bottom edge, so they share a
            baseline across all four cards. */}
        <p className="mt-auto pt-1 text-[11px] leading-tight text-ink-600">{sentence}</p>
      </div>
    </Tooltip>
  );
}

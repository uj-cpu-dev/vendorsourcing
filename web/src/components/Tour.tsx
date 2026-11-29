import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

/**
 * The first-visit tour.
 *
 * Five steps, each pinned to a real element on the page. Deliberately small in
 * scope, because a tour is a confession: every step is a place the interface
 * failed to explain itself. The rest of Batch 1 exists so this stays short.
 *
 * Three rules it follows, all of which most product tours break:
 *
 *   1. It is escapable at every step, by Escape, by the X, and by clicking
 *      the backdrop. A modal you cannot dismiss is a hostage situation.
 *   2. It never blocks the app. If a step's target is not on screen — you
 *      landed on Settings, say — that step is skipped rather than pointing at
 *      nothing.
 *   3. It remembers. Finishing or dismissing writes to localStorage and it
 *      never appears again, because the second showing of a tour is an insult.
 *
 * Focus is trapped inside the card while it is open and returned to whatever
 * had it when the tour closes — without that, a keyboard user tabs into a page
 * they cannot see behind the backdrop.
 */

const SEEN_KEY = 'vs.tour.v1';

interface Step {
  /** CSS selector for the thing being described. */
  target: string;
  title: string;
  body: string;
}

const STEPS: Step[] = [
  {
    target: '[data-tour="list-head"]',
    title: 'This is your contractor list',
    body: 'Every plumber, roofer and electrician we have found for you, with '
        + 'the email address we found on their own website.',
  },
  {
    target: '[data-tour="new-search"]',
    title: 'Click here to find new ones',
    body: 'Pick a trade and a town, and we go looking. It always shows you the '
        + 'cost before anything is spent.',
  },
  {
    target: '[data-tour="filters"]',
    title: 'Narrow the list down',
    body: 'Search by name, or pick a trade. “Best matches” hides the ones that '
        + 'fall below your quality bar.',
  },
  {
    target: '[data-tour="status"]',
    title: 'Track who you have contacted',
    body: 'Click the coloured pill on any row to mark someone as emailed. '
        + 'Green means you have written to them.',
  },
  {
    target: '[data-tour="new-search"]',
    title: 'You are ready',
    body: 'Overview, in the menu on the left, shows how many searches you have '
        + 'left and how many contractors you have found. Everything else is '
        + 'one click from there.',
  },
];

export function hasSeenTour(): boolean {
  try { return localStorage.getItem(SEEN_KEY) === '1'; } catch { return true; }
}

/** Exposed so Settings can offer "show me around again" later. */
export function resetTour() {
  try { localStorage.removeItem(SEEN_KEY); } catch { /* private browsing */ }
}

export default function Tour({ onClose }: { onClose: () => void }) {
  const [i, setI] = useState(0);
  const [dontShow, setDontShow] = useState(true);
  const [box, setBox] = useState<DOMRect | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);

  // Skip steps whose target is not on this page rather than pointing at empty
  // space. If nothing at all matches, the tour closes instead of showing five
  // cards attached to nothing.
  const steps = STEPS.filter((s) => document.querySelector(s.target));
  const step = steps[i];

  const finish = (remember: boolean) => {
    if (remember) { try { localStorage.setItem(SEEN_KEY, '1'); } catch { /* ignore */ } }
    onClose();
  };

  useEffect(() => {
    restoreFocus.current = document.activeElement as HTMLElement;
    return () => restoreFocus.current?.focus?.();
  }, []);

  useEffect(() => { if (steps.length === 0) onClose(); }, [steps.length, onClose]);

  // Track the target's position. Recomputed on scroll and resize because a
  // highlight box pinned to a stale rectangle is worse than no highlight.
  useEffect(() => {
    if (!step) return;
    const measure = () => {
      const el = document.querySelector(step.target);
      if (!el) return setBox(null);
      const r = el.getBoundingClientRect();
      // Only scroll if the target is genuinely out of view. Yanking the page
      // for something already on screen is disorienting.
      if (r.top < 80 || r.top > window.innerHeight - 120) {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      setBox(el.getBoundingClientRect());
    };
    measure();
    const t = setTimeout(measure, 350);        // after the smooth scroll settles
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      clearTimeout(t);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [step]);

  useEffect(() => { card.current?.focus(); }, [i]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { finish(dontShow); return; }
      if (e.key === 'Tab' && card.current) {
        // Focus trap: only the card's own controls are reachable.
        const focusable = card.current.querySelectorAll<HTMLElement>(
          'button, input, [href], [tabindex]:not([tabindex="-1"])');
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (!first || !last) return;
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  });

  if (!step) return null;

  /**
   * Where the card goes.
   *
   * The first version placed it at `target.bottom + 12`, flipping above when
   * that fell off screen. That is fine for a button and catastrophic for the
   * contractor table: the table is taller than the viewport, so "below it" was
   * off-screen, the flip fired, and the card landed on top of the page header
   * — covering the thing it was pointing at.
   *
   * Two fixes, both about not trusting the element's own size:
   *
   *   1. Clip the target to the viewport first. A 2,000px table becomes the
   *      part of it you can actually see, which is what a highlight should
   *      ring anyway.
   *   2. Place into whichever gap is genuinely biggest — below, above, right,
   *      left — and only then clamp. Falling back to centre-screen is better
   *      than a card half off the edge.
   */
  const M = 16;                                   // margin from any edge
  const CARD_W = 320;
  const CARD_H = 240;                             // generous; only used to choose a side
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  // The visible slice of the target.
  const clip = box ? {
    top: Math.max(0, box.top),
    left: Math.max(0, box.left),
    right: Math.min(vw, box.right),
    bottom: Math.min(vh, box.bottom),
  } : null;
  const clipped = clip && clip.bottom > clip.top && clip.right > clip.left ? clip : null;

  let top = vh / 2 - CARD_H / 2;
  let left = vw / 2 - CARD_W / 2;

  if (clipped) {
    const gap = {
      below: vh - clipped.bottom,
      above: clipped.top,
      right: vw - clipped.right,
      left:  clipped.left,
    };
    const best = (Object.keys(gap) as (keyof typeof gap)[])
      .reduce((a, b) => (gap[b] > gap[a] ? b : a));

    // Only use a side if it can actually hold the card; otherwise centre.
    if (best === 'below' && gap.below > CARD_H) {
      top = clipped.bottom + 12;
      left = clipped.left;
    } else if (best === 'above' && gap.above > CARD_H) {
      top = clipped.top - CARD_H - 12;
      left = clipped.left;
    } else if (best === 'right' && gap.right > CARD_W + M) {
      left = clipped.right + 12;
      top = clipped.top;
    } else if (best === 'left' && gap.left > CARD_W + M) {
      left = clipped.left - CARD_W - 12;
      top = clipped.top;
    }
  }

  // Clamp last, always. Nothing above may push the card off an edge.
  left = Math.min(Math.max(M, left), vw - CARD_W - M);
  top = Math.min(Math.max(M, top), vh - CARD_H - M);

  return (
    <div className="fixed inset-0 z-[100]" role="dialog" aria-modal="true"
         aria-labelledby="tour-title">
      {/* Backdrop. Clicking it leaves — the same as Escape.
          Transparent when a target is highlighted, because the highlight's
          own 9999px shadow is already doing the dimming; two overlapping
          scrims made the page almost black. */}
      <div onClick={() => finish(dontShow)}
           className={`absolute inset-0 motion-safe:animate-[fadeIn_200ms_ease-out] ${
             clipped ? '' : 'bg-ink-900/55'}`} />

      {/* The highlight: a transparent hole with a bright ring around the
          target, so the thing being described is the brightest thing visible. */}
      {clipped && (
        <div aria-hidden
             className="pointer-events-none absolute rounded-xl ring-4 ring-brand-400
                        transition-all duration-300"
             style={{
               top: clipped.top - 6, left: clipped.left - 6,
               width: clipped.right - clipped.left + 12,
               height: clipped.bottom - clipped.top + 12,
               boxShadow: '0 0 0 9999px rgba(15,23,42,0.55)',
             }} />
      )}

      <div ref={card} tabIndex={-1}
           style={{ top, left }}
           className="absolute z-10 w-80 rounded-xl bg-white p-4 shadow-2xl outline-none
                      motion-safe:animate-[popIn_200ms_ease-out]">
        <div className="flex items-start justify-between gap-2">
          <h2 id="tour-title" className="font-semibold text-ink-900">{step.title}</h2>
          <button onClick={() => finish(dontShow)} aria-label="Close the tour"
                  className="-mr-1 -mt-1 rounded-lg p-1 text-ink-400 transition
                             hover:bg-ink-100 hover:text-ink-800">
            <X size={16} aria-hidden />
          </button>
        </div>

        <p className="mt-1.5 text-sm leading-relaxed text-ink-700">{step.body}</p>

        <div className="mt-3 flex items-center gap-1.5" aria-hidden>
          {steps.map((_, n) => (
            <span key={n} className={`h-1.5 rounded-full transition-all duration-200 ${
              n === i ? 'w-5 bg-brand-600' : 'w-1.5 bg-ink-200'}`} />
          ))}
          <span className="ml-auto text-xs text-ink-400">{i + 1} of {steps.length}</span>
        </div>

        <label className="mt-3 flex items-center gap-2 text-xs text-ink-600">
          <input type="checkbox" checked={dontShow}
                 onChange={(e) => setDontShow(e.target.checked)}
                 className="accent-brand-500" />
          Don’t show this again
        </label>

        <div className="mt-3 flex items-center gap-2">
          {i > 0 && (
            <button onClick={() => setI((n) => n - 1)}
                    className="rounded-lg px-3 py-2 text-sm font-medium text-ink-600
                               transition hover:bg-ink-100">
              Back
            </button>
          )}
          <button
            onClick={() => (i === steps.length - 1 ? finish(dontShow) : setI((n) => n + 1))}
            className="ml-auto rounded-lg bg-brand-600 px-5 py-2 text-sm font-semibold
                       text-white shadow-sm transition hover:bg-brand-700
                       focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400
                       focus-visible:ring-offset-2">
            {i === steps.length - 1 ? 'Got it' : 'Next'}
          </button>
        </div>
      </div>
    </div>
  );
}

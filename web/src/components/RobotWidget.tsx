import type { Usage } from '../types';
import { useWorker } from './worker';
import { Panel } from './AppShell';
import { fmt } from './ui';
import { TINT_CARD } from './kit';

/**
 * What the helper is doing, and how much fuel is left.
 *
 * The same two facts as the metric tiles, said differently and on purpose. The
 * tiles answer "what are the numbers"; this answers "is it working right now".
 * Someone glancing at the dashboard after starting a search wants the second
 * question, and a number alone does not answer it.
 *
 * The state sentence is written in the present continuous — "asking Google
 * for contractors" — because that is what makes it read as a live thing
 * rather than a status code.
 */
export default function RobotWidget({ usage }: { usage: Usage | null }) {
  const w = useWorker();

  const busy = w?.state === 'sweeping' || w?.state === 'crawling';
  const down = w != null && !w.alive;
  // Answering but not moving. Amber, and phrased as an observation rather
  // than an instruction — systemd restarts it if it does not clear.
  const stuck = w != null && w.alive && w.stalled;

  const line = down ? 'Stopped. Nothing new will arrive until it is restarted.'
    : stuck ? 'Switched on, but nothing has moved for a few minutes.'
    : w?.state === 'sweeping' ? 'Asking Google for contractors in your towns.'
    : w?.state === 'crawling' ? 'Reading contractor websites for email addresses.'
    : w ? 'Switched on and waiting for something to do.'
    : 'Checking…';

  const leftPct = usage && usage.queries.budget > 0
    ? Math.round((usage.queries.remaining / usage.queries.budget) * 100) : 0;

  return (
    <Panel title="Your helper" pad={false}>
      <div className="px-5 pb-5 pt-4">

        {/* The gradient panel, borrowed from the reference's card.
            One saturated surface in the right-hand column gives the eye a
            place to land — the same job the filled stat card used to do,
            moved somewhere it does not compete with the charts. */}
        <div className={`relative overflow-hidden rounded-2xl p-5 text-white ${
          down ? 'bg-gradient-to-br from-bad-500 to-bad-700'
          : stuck ? 'bg-gradient-to-br from-warn-500 to-amber-700'
               : 'bg-gradient-to-br from-brand-500 to-brand-700'}`}>
          {/* Two faint arcs, top-right. The detail that makes a gradient read
              as a card rather than a coloured rectangle. */}
          <span aria-hidden
                className="pointer-events-none absolute -right-10 -top-10 h-32 w-32
                           rounded-full border-[14px] border-white/10" />
          <span aria-hidden
                className="pointer-events-none absolute -right-4 -top-16 h-32 w-32
                           rounded-full border-[14px] border-white/10" />

          <div className="relative flex items-center gap-2">
            <span aria-hidden className="relative flex h-2 w-2 items-center justify-center">
              {busy && !stuck && (
                <span className="absolute inline-flex h-full w-full rounded-full
                                 bg-white opacity-70 motion-safe:animate-ping" />
              )}
              <span className="relative inline-flex h-2 w-2 rounded-full bg-white" />
            </span>
            <p role="status" aria-live="polite"
               className="text-[12px] font-medium uppercase tracking-[0.06em] text-white/70">
              {down ? 'Stopped' : stuck ? 'Stuck' : busy ? 'Working now' : 'Ready'}
            </p>
          </div>

          <p className="nums relative mt-3 text-[28px] font-bold leading-none
                        tracking-[-0.03em]">
            {usage ? fmt(usage.queries.remaining) : '—'}
            <span className="ml-2 text-[14px] font-medium text-white/60">
              of {usage ? fmt(usage.queries.budget) : '—'} left
            </span>
          </p>

          <div className="relative mt-4 h-1.5 w-full overflow-hidden rounded-full bg-white/20">
            <div className="h-full rounded-full bg-white transition-[width] duration-700"
                 style={{ width: `${Math.max(2, leftPct)}%` }} />
          </div>

          <p className="relative mt-2 text-[12px] leading-snug text-white/70">{line}</p>
        </div>

        {/* Queue counts sit outside the card. They are not budget, and putting
            them on the same surface implies they cost something.

            Tinted rather than grey, so they belong to the same family as the
            three cards across the top and the cost summary on Sourcing. Rose
            for the queue that costs money when it runs, sky for the crawl
            queue that never does — the pairing is the same one Overview uses
            two feet to the left. */}
        {usage && (
          <div className="mt-4 grid grid-cols-2 gap-3">
            <div className={`rounded-xl border px-3 py-2.5 ${TINT_CARD.rose}`}>
              <p className="nums text-[18px] font-semibold leading-none text-ink-900">
                {fmt(usage.queue.town_trades_pending)}
              </p>
              <p className="mt-1 text-[11px] text-ink-600">searches waiting</p>
            </div>
            <div className={`rounded-xl border px-3 py-2.5 ${TINT_CARD.sky}`}>
              <p className="nums text-[18px] font-semibold leading-none text-ink-900">
                {fmt(usage.queue.sites_to_crawl)}
              </p>
              <p className="mt-1 text-[11px] text-ink-600">sites to read · free</p>
            </div>
          </div>
        )}
      </div>
    </Panel>
  );
}

import { useEffect, useState } from 'react';
import { api } from '../api';
import type { WorkerStatus } from '../types';
import { Tooltip } from './ui';

/**
 * Worker health, split into two pieces that live in different places.
 *
 *   WorkerDot   — a status light. Belongs in the header, next to the nav.
 *   WorkerAlert — a full-width warning. Belongs in the page body, above the
 *                 content, where a wide block does not fight the navigation.
 *
 * The first version put the alert inside the header row, which squashed the
 * tabs onto two lines the moment the worker went down — the layout broke
 * exactly when you most needed to read it.
 *
 * There is deliberately no "start it" button. For the API to start a systemd
 * unit it would need root, which turns a web request into a privilege
 * escalation path. The worker costs nothing to leave running and restarts
 * itself on crash and reboot, so the honest fix is to make "it is down"
 * impossible to miss rather than to make it startable from a browser.
 */

// One poller for the whole app, however many components are watching.
let current: WorkerStatus | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<(w: WorkerStatus | null) => void>();

async function poll() {
  try {
    current = await api<WorkerStatus>('/api/worker');
  } catch {
    // A failed poll is not evidence the worker is down — it usually means the
    // API is restarting. Keep the last known value rather than crying wolf.
    return;
  }
  for (const fn of listeners) fn(current);
}

export function useWorker(): WorkerStatus | null {
  const [w, setW] = useState<WorkerStatus | null>(current);

  useEffect(() => {
    listeners.add(setW);
    if (!timer) {
      void poll();
      timer = setInterval(() => { void poll(); }, 10_000);
    }
    return () => {
      listeners.delete(setW);
      if (listeners.size === 0 && timer) { clearInterval(timer); timer = null; }
    };
  }, []);

  return w;
}

/**
 * Compact status light for the header.
 *
 * "Worker ready" told you the truth and told it in our vocabulary — nobody
 * outside the team knows what a worker is. It now says what the thing is
 * DOING for you, and the pulse animation carries the same message without
 * words: moving means working.
 *
 * `prefers-reduced-motion` turns the pulse off. A pulsing dot is a small
 * delight for most people and a genuine problem for some.
 */
/**
 * THREE states, not two.
 *
 * The old logic was `alive ? working : STOPPED`, and `alive` meant "beat
 * within 30 seconds" while the worker only beat between units of work. A
 * crawl batch is up to 150 sites at a 15-second timeout, so every real crawl
 * produced a red "Helper stopped" banner over a worker doing its job. That is
 * the worst kind of bug: the alarm that cries wolf teaches people to ignore
 * the alarm.
 *
 * Now:
 *   green/blue  answering, and moving          — Ready / Working now
 *   amber       answering, nothing has moved   — Working, but stuck
 *   red         not answering at all           — Helper stopped
 *
 * Red is reserved for the one case where a human has to do something.
 */
export function WorkerDot() {
  const w = useWorker();
  if (!w) return null;

  const busy = w.state === 'sweeping' || w.state === 'crawling';
  const stuck = w.alive && w.stalled;

  const label = !w.alive ? 'Helper stopped'
    : stuck ? 'Stuck'
    : busy ? 'Working now' : 'Ready';

  const help = !w.alive
    ? 'The helper that finds contractors has stopped. Nothing new will arrive until it is restarted — see the red banner below.'
    : stuck
      ? 'The helper is switched on and answering, but nothing has moved for a few minutes. It usually clears itself; the server restarts it automatically if it does not.'
      : busy
        ? w.state === 'sweeping'
          ? 'Right now it is asking Google for contractors in your towns.'
          : 'Right now it is reading contractor websites to find email addresses.'
        : 'Our robot helper is switched on and waiting. When you start a search it goes looking for contractors for you.';

  const dot = !w.alive ? 'bg-red-500'
    : stuck ? 'bg-amber-500'
    : busy ? 'bg-blue-500' : 'bg-emerald-500';

  return (
    <Tooltip text={help}>
      <span tabIndex={0} role="status" aria-live="polite"
            aria-label={`Helper status: ${label}. ${help}`}
            className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full
                        px-2 py-1 text-xs transition focus:outline-none
                        focus-visible:ring-2 focus-visible:ring-brand-400 ${
              !w.alive ? 'font-medium text-red-700 hover:bg-red-50'
              : stuck ? 'font-medium text-amber-700 hover:bg-amber-50'
              : 'text-ink-600 hover:bg-ink-100'}`}>
        <span aria-hidden className="relative flex h-2.5 w-2.5 shrink-0 items-center justify-center">
          {/* The halo, not the dot, is what animates — so the dot stays a
              crisp, readable colour chip at all times. */}
          {/* The halo animates only when something is actually happening. A
              pulsing amber dot would claim the activity it is warning about. */}
          {w.alive && !stuck && (
            <span className={`absolute inline-flex h-full w-full rounded-full opacity-60
                              motion-safe:animate-ping ${dot}`} />
          )}
          <span className={`relative inline-flex h-2 w-2 rounded-full ${dot}`} />
        </span>
        <span className="hidden sm:inline">{label}</span>
      </span>
    </Tooltip>
  );
}

/** Full-width explanation, for the top of the page body. */
export function WorkerAlert() {
  const w = useWorker();
  const [dismissed, setDismissed] = useState(false);

  // Only for the case a human must act on. A stalled worker gets the amber
  // dot in the header and nothing more — systemd's watchdog restarts it, and
  // a full-width red banner for something that fixes itself is how people
  // learn to scroll past red banners.
  if (!w || w.alive || dismissed) return null;

  return (
    <div role="alert"
         className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="font-semibold text-red-900">
            Nothing is running searches right now
          </p>
          <p className="mt-1 text-red-800">
            {w.state === 'never_started'
              ? 'The worker has never started on this server.'
              : `The worker last responded ${w.seconds_since_beat}s ago.`}
            {' '}You can still browse and export contractors — a new search will
            just sit at 0% until it comes back.
          </p>
          <pre className="mt-2 overflow-x-auto rounded bg-red-100 px-2.5 py-1.5
                          font-mono text-xs text-red-900">
sudo systemctl restart vendorsourcing-worker</pre>
        </div>
        <button onClick={() => setDismissed(true)}
                className="shrink-0 text-xs text-red-700 underline hover:text-red-900">
          Hide
        </button>
      </div>
    </div>
  );
}

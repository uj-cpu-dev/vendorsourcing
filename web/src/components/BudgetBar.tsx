import { useEffect, useState } from 'react';
import { BatteryMedium, Users, Clock, Bot } from 'lucide-react';
import { api } from '../api';
import type { Usage } from '../types';
import { Scorecard, fmt } from './ui';

/**
 * The four numbers that decide what you can do, on every screen.
 *
 * These were four label/value pairs — accurate, dense, and requiring you to
 * already know that "town-trades" is a unit of work. Each is now a card that
 * says, in a sentence, what the number means for the person reading it.
 *
 * Three rules held throughout:
 *
 *   1. The sentence is the message; the number is the evidence. "You have 874
 *      searches left this month" answers the question. "874 / 1,000" makes you
 *      do the answering.
 *
 *   2. Progress bars only where a bar is meaningful. Queries have a ceiling,
 *      so a bar reads as "how much is left". The crawl queue has no ceiling —
 *      a bar there would imply a limit that does not exist.
 *
 *   3. The precise wording stays reachable. Every card's tooltip gives the
 *      technical version, because the person who needs "pending town-trades"
 *      is usually the person debugging something.
 */
export default function BudgetBar() {
  const [u, setU] = useState<Usage | null>(null);

  useEffect(() => {
    const load = () => { void api<Usage>('/api/usage').then(setU, () => {}); };
    load();
    // 30s: these move when a search runs, which is minutes, not seconds.
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, []);

  if (!u) return null;

  const usedPct = u.queries.budget > 0
    ? Math.round((u.queries.used / u.queries.budget) * 100) : 0;
  const leftPct = 100 - usedPct;
  const low = u.queries.remaining < 100;

  const goalPct = u.emails.target > 0
    ? Math.round((u.emails.companies / u.emails.target) * 100) : 0;
  const onTarget = u.emails.companies >= u.emails.target;

  return (
    <div className="sticky top-14 z-20 border-b border-ink-200 bg-ink-50/95 backdrop-blur">
      {/* The month stamp sits outside the card row. As a flex sibling it took
          a share of the width and left the four cards uneven. */}
      <span className="pointer-events-none absolute right-4 top-2 hidden text-xs
                       text-ink-400 lg:inline">
        {u.month}
      </span>
      <div data-tour="stats"
           className="mx-auto flex max-w-7xl flex-wrap items-stretch gap-2 px-4 py-2"
           role="group" aria-label="Your account at a glance">

        <Scorecard
          icon={<BatteryMedium size={14} aria-hidden />}
          label="Searches left"
          value={fmt(u.queries.remaining)}
          // The bar shows what REMAINS, so a full bar is good news. A bar that
          // fills as you spend looks like progress, which is backwards when
          // the thing filling up is your bill.
          pct={leftPct}
          tone={low ? 'warn' : 'default'}
          sentence={low
            ? `Nearly out — ${fmt(u.queries.remaining)} left this month`
            : `You have ${fmt(u.queries.remaining)} searches left this month`}
          help={`Google gives ${fmt(u.queries.budget)} free searches a month and you have used `
              + `${fmt(u.queries.used)} (${usedPct}%). Going past the free allowance is allowed `
              + `and costs about $0.035 a search — the New search page warns you before it happens.`}
        />

        <Scorecard
          icon={<Users size={14} aria-hidden />}
          label="Contactable"
          value={fmt(u.emails.companies)}
          pct={goalPct}
          tone={onTarget ? 'good' : 'default'}
          sentence={onTarget
            ? `Goal reached — ${fmt(u.emails.companies)} of ${fmt(u.emails.target)}`
            : `${fmt(u.emails.companies)} found · goal ${fmt(u.emails.target)}`}
          help={'Contractors with a working email address that we found published on their own '
              + 'website. We never invent an address, so this number is always smaller than the '
              + 'number of companies found.'}
        />

        <Scorecard
          icon={<Clock size={14} aria-hidden />}
          label="Waiting"
          value={fmt(u.queue.town_trades_pending)}
          sentence={u.queue.town_trades_pending === 0
            ? 'Nothing waiting — start a search to add some'
            : `${fmt(u.queue.town_trades_pending)} searches waiting in line`}
          help={'Each one is a single trade in a single town — "plumbers in Fargo". They are '
              + 'queued but not paid for; nothing is spent until a search actually runs them. '
              + 'Internally these are called pending town-trades.'}
        />

        <Scorecard
          icon={<Bot size={14} aria-hidden />}
          label="Website checks"
          value={fmt(u.queue.sites_to_crawl)}
          sentence={u.queue.sites_to_crawl === 0
            ? 'All websites read — nothing pending'
            : `${fmt(u.queue.sites_to_crawl)} websites still to read · free`}
          help={'Websites our helper still has to open and read to find email addresses. This '
              + 'costs nothing — it is our own crawler, not Google — and the queue drains on '
              + 'its own without you doing anything.'}
        />

      </div>
    </div>
  );
}

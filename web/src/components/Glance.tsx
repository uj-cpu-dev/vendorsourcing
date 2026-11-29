import type { ReactNode } from 'react';
import {
  CalendarClock, Gauge, MapPin, Target, Wrench,
} from 'lucide-react';
import type { Insights, Usage } from '../types';
import { TINT_CARD, TINT_DISC, type Tint } from './kit';

/**
 * At a glance — six derived numbers.
 *
 * This band exists because Overview's left column ran shorter than the rail
 * beside it. The first attempt at filling it was a second chart, which was a
 * mistake for a reason worth writing down: with five of six months empty, a
 * bar chart of monthly yield is five sixths white space. A chart of sparse
 * data does not fill a gap, it advertises one.
 *
 * Numbers do not have that failure mode. A figure computed from one month is
 * exactly as tall as a figure computed from twelve, and it degrades to a dash
 * rather than to an empty rectangle.
 *
 * Every one of these is derived from `usage` and `insights`, both already
 * fetched by the page. No new request, nothing that can load separately and
 * leave a hole while the rest of the page is done.
 *
 * They were chosen by asking what someone says out loud in front of this
 * dashboard: how close are we, how well is it working, how much does one
 * address cost us, when do we get there, what are we mostly finding, and how
 * good are they.
 */

interface Item {
  tint: Tint;
  icon: ReactNode;
  label: string;
  value: string;
  hint: string;
}

/** `—` for "we cannot know this yet", never 0. They are different claims, and
 *  a confident zero is the one that gets repeated in a meeting. */
const DASH = '—';

export default function Glance({ usage, insights }: {
  usage: Usage | null;
  insights: Insights | null;
}) {
  const u = usage;
  const series = insights?.series ?? [];
  const trades = insights?.trades ?? [];

  const found = series.reduce((n, d) => n + d.vendors_found, 0);
  const reachable = series.reduce((n, d) => n + d.contactable, 0);
  const queries = series.reduce((n, d) => n + d.queries, 0);

  /** Months with any activity at all. Averaging over six months when five of
   *  them predate the system understates the rate by a factor of six. */
  const live = series.filter((d) => d.vendors_found > 0 || d.queries > 0);
  const perMonth = live.length > 0 ? reachable / live.length : 0;

  const remainingToGoal = u ? Math.max(0, u.emails.target - u.emails.companies) : 0;
  const monthsToGoal = perMonth > 0 ? remainingToGoal / perMonth : null;

  const topTrade = trades[0];
  const tradeShare = topTrade && found > 0
    ? Math.round((topTrade.found / found) * 100) : null;

  const items: Item[] = [
    {
      tint: 'mint',
      icon: <Target size={16} aria-hidden />,
      label: 'Toward the goal',
      value: u && u.emails.target > 0
        ? `${Math.round((u.emails.companies / u.emails.target) * 100)}%` : DASH,
      hint: u ? `${remainingToGoal.toLocaleString('en-US')} still to find` : ' ',
    },
    {
      tint: 'amber',
      icon: <Gauge size={16} aria-hidden />,
      label: 'Reachable',
      value: found > 0 ? `${Math.round((reachable / found) * 100)}%` : DASH,
      hint: found > 0
        ? `${reachable.toLocaleString('en-US')} of ${found.toLocaleString('en-US')} found`
        : 'nothing found yet',
    },
    {
      tint: 'rose',
      icon: <Wrench size={16} aria-hidden />,
      // Cost per usable address is the number that decides whether the whole
      // approach is affordable at ten times the size. It belongs on the page.
      label: 'Queries each',
      value: reachable > 0 ? (queries / reachable).toFixed(1) : DASH,
      hint: reachable > 0 ? 'spent per contactable address' : 'no addresses yet',
    },
    {
      tint: 'sky',
      icon: <CalendarClock size={16} aria-hidden />,
      label: 'Goal reached in',
      value: monthsToGoal === null ? DASH
        : monthsToGoal === 0 ? 'Done'
        : monthsToGoal < 1 ? 'This month'
        : `${Math.ceil(monthsToGoal)} mo`,
      hint: perMonth > 0
        ? `at ${Math.round(perMonth).toLocaleString('en-US')} a month`
        : 'run a search to find out',
    },
    {
      tint: 'mint',
      icon: <Wrench size={16} aria-hidden />,
      label: 'Biggest trade',
      value: topTrade ? topTrade.label : DASH,
      hint: tradeShare !== null ? `${tradeShare}% of everyone found` : 'no trades yet',
    },
    {
      tint: 'amber',
      icon: <MapPin size={16} aria-hidden />,
      label: 'Markets live',
      value: u ? u.queue.town_trades_pending > 0 ? 'Working' : 'Idle' : DASH,
      hint: u
        ? `${u.queue.town_trades_pending.toLocaleString('en-US')} searches queued up`
        : ' ',
    },
  ];

  return (
    <section className="card p-6">
      <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h2 className="text-[12px] font-semibold uppercase tracking-[0.05em] text-ink-500">
          At a glance
        </h2>
        <p className="text-[14px] text-ink-900">
          The numbers behind the charts
        </p>
      </header>

      {/* Two-up on a phone, three across a tablet, all six on a desktop. The
          count divides evenly at every step, so no breakpoint ever leaves a
          lone tile on its own row — which is the specific thing that made the
          three cards above look broken between 1280 and 1536. */}
      <dl className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3 2xl:grid-cols-6">
        {items.map((it, i) => (
          <div key={i}
               className={`rounded-xl border px-3.5 py-3 ${TINT_CARD[it.tint]}`}>
            <dt className="flex items-center gap-2">
              <span aria-hidden
                    className={`flex h-6 w-6 shrink-0 items-center justify-center
                                rounded-full text-white ${TINT_DISC[it.tint]}`}>
                {it.icon}
              </span>
              <span className="truncate text-[11px] font-medium uppercase
                               tracking-[0.04em] text-ink-500">
                {it.label}
              </span>
            </dt>
            <dd className="nums mt-2 truncate text-[20px] font-bold leading-none
                           text-ink-900"
                title={it.value}>
              {it.value}
            </dd>
            <p className="mt-1 truncate text-[11px] text-ink-500" title={it.hint}>
              {it.hint}
            </p>
          </div>
        ))}
      </dl>
    </section>
  );
}

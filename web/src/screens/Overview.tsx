import { useEffect, useState } from 'react';
import { BatteryMedium, Bot, Clock, Users } from 'lucide-react';
import { api } from '../api';
import type { Insights, Usage } from '../types';
import { ChartCard, RangePicker, StatCard, StatCardSkeleton } from '../components/kit';
import { TradeMixChart, VelocityChart } from '../components/charts';
import Pipeline from '../components/Pipeline';
import Glance from '../components/Glance';

/**
 * Overview.
 *
 * Three tinted cards, two charts, the funnel, and a strip of derived numbers.
 * The rail beside it (helper, notes, activity) is the shell's `aside`.
 *
 * A note on the shape, because it has now been wrong twice in both
 * directions. The cards are `xl:grid-cols-3` and must stay that way: the rail
 * appears at `xl`, so any breakpoint LATER than `xl` for the cards leaves a
 * window where the rail is present and the cards have wrapped to two-plus-one,
 * which tears a card-sized hole in the middle of the page. The two
 * breakpoints have to be the same one.
 *
 * And the page does not try to make its two columns end at the same pixel.
 * They cannot — their contents grow independently. What it does instead is
 * keep the left column full of things worth reading, so the shorter column is
 * short by a little rather than by a screenful.
 */
export default function Overview({ onGo, usage }: {
  onGo: (tab: 'vendors' | 'search' | 'news') => void;
  usage: Usage | null;
}) {
  const [ins, setIns] = useState<Insights | null>(null);
  const [months, setMonths] = useState(6);

  useEffect(() => {
    setIns(null);
    void api<Insights>(`/api/insights?months=${months}`).then(setIns, () => {});
  }, [months]);

  const u = usage;
  const series = ins?.series ?? [];

  /** Month over month, or null when the previous month was zero — "up 100%"
   *  from nothing is true and useless, and the chip says "no change" instead. */
  const trendOf = (get: (p: typeof series[number]) => number): number | null => {
    if (series.length < 2) return null;
    const now = get(series[series.length - 1]!);
    const prev = get(series[series.length - 2]!);
    if (prev === 0) return null;
    return ((now - prev) / prev) * 100;
  };

  const usedPct = u && u.queries.budget > 0
    ? Math.round((u.queries.used / u.queries.budget) * 100) : 0;
  const goalPct = u && u.emails.target > 0
    ? Math.round((u.emails.companies / u.emails.target) * 100) : 0;

  /**
   * What the queue is worth, and how long it would take.
   *
   * QUERIES_PER_SEARCH and CONTACTS_PER_SEARCH are the measured figures from
   * `measured_yield` (2 queries per town-trade, 2.6 contacts per search). They
   * are constants here rather than a fetch because this is a one-line
   * subtitle, not a forecast — and the honest version of a rough number is a
   * rounded one, so it reads "about 4,900" rather than "4,873".
   */
  const QUERIES_PER_SEARCH = 2;
  const CONTACTS_PER_SEARCH = 2.6;
  const queued = u?.queue.town_trades_pending ?? 0;
  const monthsToClear = u && u.queries.budget > 0
    ? (queued * QUERIES_PER_SEARCH) / u.queries.budget : null;
  const queueSubtitle = !u ? undefined
    : queued === 0 ? 'Nothing waiting — add a market to queue more'
    : `~${Math.round(queued * CONTACTS_PER_SEARCH).toLocaleString('en-US')} contacts if run`
      + (monthsToClear && monthsToClear >= 1
          ? ` · ${Math.round(monthsToClear)} months at this budget`
          : ' · this month’s budget covers it');

  return (
    <div className="space-y-6">

      {/* --------------------------------------------------------- cards */}
      <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
        {!u ? (
          <><StatCardSkeleton /><StatCardSkeleton /><StatCardSkeleton /></>
        ) : (
          <>
            {/* Pastel rather than one filled card. Three tints separate the
                three numbers without any of them shouting — which is what a
                solid fill does, and why the filled version kept pulling the
                eye away from the charts. */}
            <StatCard
              tint="mint"
              icon={<Users size={20} aria-hidden />}
              title="Contactable"
              value={u.emails.companies}
              trend={trendOf((p) => p.contactable)}
              subtitle={`${goalPct}% of the ${u.emails.target.toLocaleString('en-US')} goal`}
              footer={{ label: 'See the list', onClick: () => onGo('vendors') }} />

            <StatCard
              tint="amber"
              tone={u.queries.remaining < 100 ? 'warn' : 'brand'}
              icon={<BatteryMedium size={20} aria-hidden />}
              title="Search budget"
              value={u.queries.remaining}
              trend={trendOf((p) => p.queries)}
              subtitle={`${usedPct}% of this month used`}
              footer={{ label: 'Start a search', onClick: () => onGo('search') }} />

            {/* Not "not yet paid for". That was my phrasing, it meant "no
                Google query has been spent on these yet", and every reader
                took it as unpaid credits or locked leads. What the number
                actually drives is a budget decision, so it now says what it
                would produce and how long it would take. */}
            <StatCard
              tint="rose"
              icon={<Clock size={20} aria-hidden />}
              title="Queued work"
              value={u.queue.town_trades_pending}
              subtitle={queueSubtitle}
              footer={{ label: 'Add more markets', onClick: () => onGo('search') }} />
          </>
        )}
      </div>

      {/* ---------------------------------------------------- the charts */}
      <div className="grid gap-5 lg:grid-cols-5">
        {/* `hero-lime` is inert in Daylight and inverts to a solid lime panel
            with black content in Neon — the one card per screen that carries
            the accent as a FILL. It is on the widest card because that is
            where the reference puts it, and because a small inverted card
            reads as an error rather than as emphasis. */}
        <ChartCard
          title="Sourcing velocity"
          subtitle="What you spent against what you got back"
          className="hero-lime lg:col-span-3"
          actions={
            <RangePicker
              label="How far back to chart"
              value={months}
              onChange={setMonths}
              options={[
                { value: 3, label: '3 months' },
                { value: 6, label: '6 months' },
                { value: 12, label: '1 year' },
              ]} />
          }>
          {ins ? <VelocityChart data={ins.series} />
               : <div className="h-48 animate-pulse rounded-xl bg-ink-100" />}
        </ChartCard>

        <ChartCard
          title="Where they came from"
          subtitle="Contractors found, by trade"
          className="lg:col-span-2">
          {ins ? <TradeMixChart data={ins.trades} />
               : <div className="h-48 animate-pulse rounded-xl bg-ink-100" />}
        </ChartCard>
      </div>

      {/* The funnel. The three cards say how many we FOUND; this says what
          happened to them afterwards. */}
      <Pipeline onOpen={() => onGo('vendors')} />

      {/* The band that was empty.
          Six derived numbers rather than a seventh chart: they are cheap in
          height, they are the answers people actually ask out loud, and every
          one of them is computed from data already on the page — no new
          request, and nothing that can be empty while the rest is not. */}
      <Glance usage={usage} insights={ins} />

      {/* A fourth number that does not deserve a card of its own. The crawl
          queue is free and self-draining; it matters only when it is stuck. */}
      {u && (
        <p className="flex items-center gap-2 text-[13px] text-ink-400">
          <Bot size={14} aria-hidden className="shrink-0" />
          <span className="nums">
            {u.queue.sites_to_crawl.toLocaleString('en-US')} websites still to read —
            free, and the helper works through them on its own.
          </span>
        </p>
      )}
    </div>
  );
}

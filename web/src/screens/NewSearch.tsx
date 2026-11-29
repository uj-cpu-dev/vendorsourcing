import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Binoculars, Check, MapPin, Receipt, Scale, Search, SlidersHorizontal, Star, Wrench,
} from 'lucide-react';
import { api } from '../api';
import type { Country, Estimate, MeasuredYield, StartedSearch, Trade } from '../types';
import { Button, Card, ErrorBox, Spinner, Stat, fmt } from '../components/ui';

/**
 * New Search — the whole job, on one page.
 *
 * Replaces the old two-page flow, where you added coverage on one tab and
 * searched it on another. Nobody understood the split: adding a town is free
 * and searching costs money, but that distinction lived in a page boundary
 * rather than on screen, so people added coverage and expected results.
 *
 * Now it reads top to bottom: what trade, where, what it will cost, go.
 *
 * The consequence, and it is the important one: typing a city here CREATES
 * coverage for it. A search can only run against towns that exist in the
 * database, so "search Houston" has to mean "add Houston, then search it".
 * Both halves happen in one transaction server-side — see start_search() in
 * migration 027 — so a failure cannot leave towns created with no job.
 */

interface Location {
  /** What the user typed. Not yet resolved to anything. */
  input: string;
  /** Miles around it. The old Coverage page called this "service radius". */
  radius: number;
}

export interface SearchForm {
  country: string;
  location: Location;
  /** trade_key, not id — the key is stable across countries. */
  trades: Set<string>;
  /** How many contactable contractors this run should aim for. */
  targetEmails: number;
  /** Phrasings per trade per town. Advanced; the preset sets it. */
  templates: number;
}

const PRESETS = [
  { id: 'wide',     name: 'Go wide',   blurb: 'Most towns for the money',
    Icon: Binoculars, templates: 2 },
  { id: 'balanced', name: 'Balanced',  blurb: 'A fuller look',
    Icon: Scale,      templates: 4 },
  { id: 'deep',     name: 'Deep dive', blurb: 'Everything, one market',
    Icon: Search,     templates: 7 },
] as const;

/**
 * The trades people actually pick, by trade_key.
 *
 * Twenty-odd equal-looking cards is a wall. These six go in a "Popular" strip
 * above it so the common case is one click rather than a hunt. The order is
 * from what a property manager calls out most: leaks, heat, roof, power.
 *
 * Keyed on trade_key, not label — see the localisation note in vocab.ts.
 */
const POPULAR = ['plumber', 'hvac', 'roofer', 'electrician',
                 'handyman', 'landscaping'] as const;

/**
 * Roughly how long a run takes, in words.
 *
 * A search is one Google call plus a crawl per site found; measured, that
 * lands near four seconds per search. Deliberately vague ("about 2 minutes")
 * because a precise figure would be a promise we cannot keep — the crawl
 * queue drains on its own schedule.
 */
function roughTime(searches: number): string {
  if (searches <= 0) return '—';
  const mins = Math.round((searches * 4) / 60);
  if (mins < 1) return 'under a minute';
  if (mins < 60) return `about ${mins} minute${mins === 1 ? '' : 's'}`;
  const hrs = Math.round(mins / 60);
  return `about ${hrs} hour${hrs === 1 ? '' : 's'}`;
}

export default function NewSearch({ isAdmin, onStarted }: {
  isAdmin: boolean;
  /**
   * Hands back everything the start reported, not just the id. The counts are
   * only knowable at this moment; the progress view cannot reconstruct them.
   */
  onStarted: (started: StartedSearch) => void;
}) {
  const [countries, setCountries] = useState<Country[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [measured, setMeasured] = useState<MeasuredYield | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);

  const [form, setForm] = useState<SearchForm>({
    country: 'US',
    location: { input: '', radius: 25 },
    trades: new Set<string>(),
    targetEmails: 100,
    templates: 2,
  });
  const [presetId, setPresetId] = useState('wide');

  // One updater, so every control mutates the same shape and nothing drifts
  // out of sync the way it did across two pages.
  const set = <K extends keyof SearchForm>(k: K, v: SearchForm[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  useEffect(() => {
    void (async () => {
      try {
        // Budget comes back with every estimate, so it is not fetched here —
        // one number, one source, no chance of the header and the price tag
        // disagreeing.
        const [c, t, y] = await Promise.all([
          api<Country[]>('/api/countries'),
          api<Trade[]>('/api/trades'),
          api<MeasuredYield | null>('/api/yield'),
        ]);
        setCountries(c);
        setTrades(t.filter((x) => x.active));
        setMeasured(y);
        // Start on the account's country rather than a hardcoded US.
        const selected = c.find((x) => x.selected);
        if (selected) setForm((f) => ({ ...f, country: selected.code }));
      } catch (err) { setError(err); }
      finally { setLoading(false); }
    })();
  }, []);

  // Changing country changes what the trades are CALLED, so reload them and
  // drop any selection that no longer applies.
  useEffect(() => {
    if (loading) return;
    let cancelled = false;
    void api<Trade[]>(`/api/trades?country=${form.country}`).then((t) => {
      if (cancelled) return;
      const active = t.filter((x) => x.active);
      setTrades(active);
      const keys = new Set(active.map((x) => x.trade_key));
      setForm((f) => ({
        ...f,
        trades: new Set([...f.trades].filter((k) => keys.has(k))),
      }));
    }, () => {});
    return () => { cancelled = true; };
  }, [form.country, loading]);

  const country = countries.find((c) => c.code === form.country);

  // Popular trades, in POPULAR's order, filtered to what this country has.
  const popular = POPULAR
    .map((k) => trades.find((t) => t.trade_key === k))
    .filter((t): t is Trade => t !== undefined);

  // -------------------------------------------------------------- estimate
  // Repriced whenever the form changes, debounced so typing a town name is
  // one request rather than one per keystroke. `seq` guards against a slow
  // early response landing after a fast later one and showing a stale price.
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [pricing, setPricing] = useState(false);
  const seq = useRef(0);

  const tradeKeys = useMemo(() => [...form.trades].sort().join(','),
    [form.trades]);

  useEffect(() => {
    if (loading) return;
    const mine = ++seq.current;
    setPricing(true);
    const t = setTimeout(() => {
      void api<Estimate>('/api/jobs/estimate', {
        method: 'POST',
        body: {
          templates: form.templates,
          max_pages: 1,
          trades: tradeKeys === '' ? [] : tradeKeys.split(','),
          location: form.location.input.trim() || undefined,
          radius: form.location.radius,
          target_emails: form.targetEmails,
        },
      }).then((e) => {
        if (mine !== seq.current) return;
        setEstimate(e);
        setPricing(false);
      }, (err) => {
        if (mine !== seq.current) return;
        setError(err);
        setPricing(false);
      });
    }, 400);
    return () => clearTimeout(t);
  }, [loading, tradeKeys, form.templates, form.targetEmails,
      form.location.input, form.location.radius, form.country]);

  /**
   * The sizing is NOT computed here.
   *
   * `planned_searches` comes back from the server, from the same function the
   * start button calls. When the two were computed separately — once in SQL to
   * reserve budget, once in TypeScript to draw the screen — they could disagree,
   * and the disagreement would only ever surface as a bill.
   *
   * What is left here is presentation: the money, and the sentence explaining
   * which ceiling bound the run.
   */
  const plan = useMemo(() => {
    if (!estimate) return null;

    // Every number that reaches the screen goes through this first.
    //
    // A field the API did not send is `undefined`, and `undefined * 2.6` is
    // NaN, which renders as the literal string "NaN" on a card about money.
    // That happened once, when the UI shipped ahead of the API. A missing
    // number must read as "not known" — which is what null renders as — and
    // never as a number-shaped lie.
    const num = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? v : null;

    const yieldPer = num(Number(estimate.yield_per_search));
    const searches = num(estimate.planned_searches);
    const queries = num(estimate.planned_queries);

    const billable = queries == null ? null : Math.max(0,
      (estimate.budget.used + queries) - estimate.budget.free_tier);

    return {
      searches,
      queries,
      yieldPer,
      expectedEmails: yieldPer != null && searches != null
        ? Math.round(searches * yieldPer) : null,
      billable,
      cost: billable == null ? null : billable * estimate.cost_per_query_usd,
      cappedByTarget: estimate.capped_by === 'target',
      cappedByBudget: estimate.capped_by === 'budget',
      /** False when the server did not size the run — see `num` above. */
      sized: searches != null,
    };
  }, [estimate]);

  // ----------------------------------------------------------------- start
  const [starting, setStarting] = useState(false);

  const start = async () => {
    if (!plan || !plan.sized || plan.searches === 0) return;
    setStarting(true);
    setError(null);
    try {
      const r = await api<StartedSearch>('/api/jobs/search', {
        method: 'POST',
        body: {
          templates: form.templates,
          max_pages: 1,
          trades: [...form.trades],
          location: form.location.input.trim() || undefined,
          radius: form.location.radius,
          target_emails: form.targetEmails,
        },
      });
      onStarted(r);
    } catch (err) {
      setError(err);
      setStarting(false);
    }
  };

  const toggleTrade = (key: string) => {
    const next = new Set(form.trades);
    if (next.has(key)) next.delete(key); else next.add(key);
    set('trades', next);
  };

  // Which steps are done. Step 1 is the only one that can genuinely be
  // incomplete — 2, 3 and 4 all have working defaults — so the indicator is
  // honest rather than decorative: it marks a step complete only when a
  // choice has actually been made there.
  const steps = [
    { n: 1, label: 'Trades', done: form.trades.size > 0 },
    { n: 2, label: 'Where',  done: form.location.input.trim() !== '' },
    { n: 3, label: 'Depth',  done: true },
    { n: 4, label: 'Go',     done: (plan?.searches ?? 0) > 0 },
  ];

  /** Why the button is dead, in the user's terms. Null when it is not. */
  const blockedReason: { text: string; jump?: string } | null =
    !isAdmin ? { text: 'Only an admin can start a search. Ask whoever set up this account.' }
    : estimate == null ? null
    : !estimate.location_ok
      ? { text: `We could not find “${form.location.input.trim()}” in ${country?.name}. `
               + 'Try a nearby larger town, or clear the box to search markets you already hold.',
          jump: 'step-2' }
    : !plan?.sized
      ? { text: 'The app and the server are out of step, so we cannot price this run. Redeploy before starting anything.' }
    : plan.searches === 0
      ? estimate.total_town_trades === 0
        ? { text: 'Nothing is queued to search. Pick at least one trade, or type a town to add a new market.',
            jump: 'step-1' }
        : { text: 'Your monthly budget is spent, so nothing can run right now. Raise it in Settings or wait for next month.' }
    : null;

  if (loading) {
    return <div className="py-12 text-center"><Spinner label="Loading…" /></div>;
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">New search</h1>
        <p className="mt-1 text-sm text-ink-600">
          Pick what you are looking for and where. Nothing is spent until you
          press the button, and the cost is shown before you do.
        </p>
      </div>

      {error != null && <ErrorBox error={error} />}

      {/* A progress rail, not just decoration: each step is a link that
          scrolls to its card, so "go back and fix step 1" is one click from
          anywhere on a long page. */}
      {/* `top-0`, not `top-32`.
          The 32 dated from the old layout, where a page header and a stats bar
          were both sticky above this. In the shell the header lives outside
          the scroll container, so an offset parks the rail 128px down the page
          — floating over the middle of the form, which is what it was doing. */}
      <nav aria-label="Search steps"
           className="sticky top-0 z-20 flex items-center gap-1 rounded-2xl border
                      border-ink-200 bg-white/95 p-1.5
                      shadow-[0_1px_3px_rgba(17,24,39,0.04)] backdrop-blur-md">
        {steps.map((st, i) => (
          <div key={st.n} className="flex flex-1 items-center gap-1">
            <a href={`#step-${st.n}`}
               aria-current={st.done ? undefined : 'step'}
               className={`flex min-w-0 flex-1 items-center gap-2 rounded-xl px-3 py-2
                           text-[13px] font-medium transition-colors duration-150
                           hover:bg-ink-100 ${
                 st.done ? 'text-ink-900' : 'text-ink-500'}`}>
              <span aria-hidden
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full
                                text-[10px] font-semibold transition-colors duration-150 ${
                      st.done ? 'bg-brand-600 text-white' : 'bg-ink-200 text-ink-500'}`}>
                {st.done ? <Check size={11} strokeWidth={3} /> : st.n}
              </span>
              <span className="truncate">{st.label}</span>
              <span className="sr-only">{st.done ? '(done)' : '(not done yet)'}</span>
            </a>
            {i < steps.length - 1 && (
              <span aria-hidden className="hidden h-px w-3 shrink-0 bg-ink-200 sm:block" />
            )}
          </div>
        ))}
      </nav>

      {/* ------------------------------------------------------- 1. trades */}
      <Card id="step-1" icon={<Wrench size={18} aria-hidden />} tint="mint"
            title="1. What are you looking for?"
            subtitle={form.trades.size === 0
              ? 'Nothing selected — that means every trade.'
              : `${form.trades.size} selected.`}>
        {/* The six people reach for first, above the full grid. Same control,
            same state — this is a shortcut, not a separate mode. */}
        {popular.length > 0 && (
          <div className="mb-4">
            <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-ink-500">
              <Star size={12} aria-hidden className="fill-amber-400 text-amber-400" />
              Popular
            </p>
            <div className="flex flex-wrap gap-2">
              {popular.map((t) => {
                const on = form.trades.has(t.trade_key);
                return (
                  <button key={t.trade_key} onClick={() => toggleTrade(t.trade_key)}
                          aria-pressed={on}
                          className={`inline-flex items-center gap-1.5 rounded-full border
                                      px-3.5 py-1.5 text-[13px] font-medium capitalize
                                      transition-all duration-150 active:scale-[0.97] ${
                            on ? 'border-brand-600 bg-brand-600 text-white'
                               : 'border-ink-200 bg-white hover:border-ink-300 hover:bg-ink-50'}`}>
                    {on && <Check size={13} strokeWidth={3} aria-hidden
                                  className="motion-safe:animate-[popIn_200ms_ease-out]" />}
                    {t.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-4">
          {trades.map((t) => {
            const on = form.trades.has(t.trade_key);
            return (
              <button key={t.trade_key} onClick={() => toggleTrade(t.trade_key)}
                aria-pressed={on}
                className={`rounded-xl border px-3 py-2.5 text-left text-[13px]
                            transition-all duration-150 active:scale-[0.98] ${
                  on ? 'border-brand-600 bg-brand-50 text-brand-700'
                     : 'border-ink-200 bg-white hover:border-ink-300 hover:bg-ink-50'}`}>
                <span className="flex items-center gap-1.5 font-medium capitalize">
                  {on && <Check size={13} strokeWidth={3} aria-hidden
                                className="shrink-0 text-brand-600
                                           motion-safe:animate-[popIn_200ms_ease-out]" />}
                  {t.label}
                </span>
                {t.aliases && t.aliases.length > 0 && (
                  <span className="mt-0.5 block truncate text-xs text-ink-400">
                    also {t.aliases[0]}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="mt-3 flex items-center gap-3" aria-live="polite">
          <span className="text-xs font-medium text-ink-700">
            {form.trades.size === 0
              ? 'No trades picked — we will search all of them'
              : `${form.trades.size} trade${form.trades.size === 1 ? '' : 's'} selected`}
          </span>
          {form.trades.size > 0 && (
            <button onClick={() => set('trades', new Set())}
                    className="text-xs text-ink-600 underline hover:text-ink-900">
              Clear
            </button>
          )}
        </div>
      </Card>

      {/* ----------------------------------------------------- 2. location */}
      <Card id="step-2" icon={<MapPin size={18} aria-hidden />} tint="amber"
            title="2. Where?"
            subtitle="A town, or a postcode. Everything within the radius comes with it, including across a border.">
        <div className="grid gap-4 lg:grid-cols-[200px_1fr_220px]">
          <label className="block">
            <span className="text-sm font-medium text-ink-800">Country</span>
            <select
              value={form.country}
              onChange={(e) => set('country', e.target.value)}
              className="mt-1.5 h-9 w-full rounded-lg border border-ink-200 bg-white px-2.5
                         text-[13px] transition-colors duration-150 hover:border-ink-300
                         focus:border-brand-600 focus:outline-none">
              {countries.filter((c) => c.active).map((c) => (
                <option key={c.code} value={c.code}>{c.name}</option>
              ))}
            </select>
            {country && !country.geonames_ready && (
              <p className="mt-1.5 text-xs text-amber-700">
                Postcode data for {country.name} is not loaded, so locations
                there will not resolve yet.
              </p>
            )}
          </label>

          <label className="block">
            <span className="text-sm font-medium text-ink-800">
              Town or {country?.postcode_label.toLowerCase() ?? 'postcode'}
            </span>
            <input
              value={form.location.input}
              onChange={(e) => set('location', { ...form.location, input: e.target.value })}
              placeholder={country
                ? `${country.postcode_example}  ·  or a town name`
                : 'Fargo, ND'}
              spellCheck={false}
              className="mt-1.5 h-9 w-full rounded-lg border border-ink-200 bg-white px-3
                         text-[13px] transition-colors duration-150
                         placeholder:text-ink-300 hover:border-ink-300
                         focus:border-brand-600 focus:outline-none" />
            <p className="mt-1.5 text-xs text-ink-600">
              {form.location.input.trim() === ''
                ? 'Leave empty to work down every market you already hold, '
                  + 'highest priority first.'
                : `Searches ${form.location.input.trim()} and everything within `
                  + `${form.location.radius} miles.`}
            </p>
          </label>

          <label className="block">
            <span className="text-sm font-medium text-ink-800">Radius</span>
            <div className="mt-2.5 flex items-center gap-3">
              <input type="range" min={5} max={60} step={5}
                     value={form.location.radius}
                     onChange={(e) => set('location', {
                       ...form.location, radius: Number(e.target.value),
                     })}
                     className="flex-1 accent-brand-500" />
              <span className="nums w-14 text-right text-sm">
                {form.location.radius} mi
              </span>
            </div>
            <p className="mt-1.5 text-xs text-ink-600">
              Wider picks up more towns and costs proportionally more.
            </p>
          </label>
        </div>

        <RadiusPreview
          place={estimate?.resolved_city ?? form.location.input.trim()}
          region={estimate?.resolved_region ?? null}
          radius={form.location.radius}
          towns={estimate?.new_towns ?? 0}
          resolved={estimate?.location_ok !== false && !!form.location.input.trim()} />
      </Card>

      {/* -------------------------------------------------- 3. how thorough */}
      <Card id="step-3" icon={<SlidersHorizontal size={18} aria-hidden />} tint="rose"
            title="3. How thorough?"
            subtitle="More phrasings per trade find more contractors and cost proportionally more.">
        <div className="grid gap-2 sm:grid-cols-3">
          {PRESETS.map((p) => {
            const on = presetId === p.id;
            const { Icon } = p;
            // Time is estimated at THIS preset's depth, not the current one,
            // so the three cards can be compared against each other.
            const searches = estimate
              ? Math.round(estimate.planned_searches * (form.templates / p.templates))
              : 0;
            return (
              <button key={p.id}
                onClick={() => { setPresetId(p.id); set('templates', p.templates); }}
                aria-pressed={on}
                className={`rounded-2xl border p-4 text-left transition-all duration-150
                            active:scale-[0.99] ${
                  on ? 'border-brand-600 bg-brand-50'
                     : 'border-ink-200 bg-white hover:border-ink-300 hover:bg-ink-50'}`}>
                <span className="flex items-center gap-2">
                  <span aria-hidden
                        className={`flex h-10 w-10 shrink-0 items-center justify-center
                                    rounded-xl ${
                          on ? 'bg-brand-600 text-white' : 'bg-ink-100 text-ink-500'}`}>
                    <Icon size={16} />
                  </span>
                  <span className={`font-semibold ${on ? 'text-brand-700' : ''}`}>
                    {p.name}
                  </span>
                </span>
                <span className="mt-1.5 block text-sm text-ink-600">{p.blurb}</span>
                <span className="nums mt-1.5 block text-xs text-ink-400">
                  {p.templates} queries per trade, per town
                </span>
                {searches > 0 && (
                  <span className="mt-0.5 block text-xs text-ink-400">
                    {roughTime(searches)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </Card>

      {/* ---------------------------------------------- 4. how many, and cost */}
      <Card id="step-4" icon={<Receipt size={18} aria-hidden />} tint="sky"
            title="4. How many, and what it costs"
            subtitle="Everything below is a preview. Nothing is spent and no market is created until you press the button.">
        <label className="block max-w-md">
          <span className="text-sm font-medium text-ink-800">
            Contactable contractors to aim for
          </span>
          <div className="mt-2.5 flex items-center gap-3">
            <input type="range" min={50} max={2000} step={50}
                   value={form.targetEmails}
                   onChange={(e) => set('targetEmails', Number(e.target.value))}
                   className="flex-1 accent-brand-500" />
            <span className="nums w-16 text-right text-sm font-semibold">
              {fmt(form.targetEmails)}
            </span>
          </div>
          <p className="mt-1.5 text-xs text-ink-600">
            {plan?.yieldPer != null && plan.sized
              ? `We stop after whole towns, not mid-town — so the run is sized `
                + `to ${fmt(plan.searches)} searches at a measured `
                + `${plan.yieldPer.toFixed(1)} contacts each.`
              : 'No measured yield yet, so this cannot be converted into a '
                + 'number of searches. The first run will search everything '
                + 'selected and teach us the rate.'}
          </p>
        </label>

        <div className="mt-5 border-t border-ink-100 pt-4">
          {pricing && estimate == null ? (
            <Spinner label="Pricing…" />
          ) : estimate == null ? (
            <p className="text-sm text-ink-600">No estimate yet.</p>
          ) : !estimate.location_ok ? (
            <p className="text-sm text-amber-800">
              Could not find “{form.location.input.trim()}” in {country?.name}.
              Try a {country?.postcode_label.toLowerCase() ?? 'postcode'}, or a
              larger nearby town.
              {country && !country.geonames_ready
                && ' Postcode data for this country is not loaded yet, which is'
                   + ' the likely reason.'}
            </p>
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <Stat tint="mint" label="Searches this run" value={fmt(plan?.searches)}
                      hint={`${estimate.per_town_trade} queries each`} />
                <Stat tint="amber" label="Queries used"
                      value={fmt(plan?.queries)}
                      hint={`${fmt(estimate.budget.remaining)} left in budget`}
                      tone={plan?.queries != null
                            && plan.queries > estimate.budget.free_remaining
                            ? 'warn' : 'default'} />
                <Stat tint="sky" label="Expected contacts"
                      value={plan?.expectedEmails != null
                             ? fmt(plan.expectedEmails) : '—'}
                      hint={estimate.yield_sample > 0
                            ? `from ${fmt(estimate.yield_sample)} measured searches`
                            : 'not measured yet'} />
                <Stat tint="rose" label="Billable"
                      value={plan?.cost == null ? '—'
                             : plan.cost > 0 ? `$${plan.cost.toFixed(2)}`
                             : '$0.00'}
                      hint={plan?.billable == null ? 'not known'
                            : plan.billable > 0
                              ? `${fmt(plan.billable)} queries past the free tier`
                              : 'inside the free tier'}
                      tone={plan?.cost != null && plan.cost > 0 ? 'warn' : 'good'} />
              </div>

              <div className="mt-3 space-y-2 text-sm">
                {estimate.new_towns > 0 && (
                  <p className="text-ink-700">
                    <strong className="nums">{fmt(estimate.new_towns)}</strong> new
                    {estimate.new_towns === 1 ? ' market' : ' markets'} around{' '}
                    {estimate.resolved_city}
                    {estimate.resolved_region ? `, ${estimate.resolved_region}` : ''}
                    {' '}will be added when you start. Adding them is free; only
                    searching them costs anything.
                  </p>
                )}

                {plan?.cappedByTarget && (
                  <p className="text-ink-700">
                    Only part of what you selected fits your target of{' '}
                    {fmt(form.targetEmails)} contacts. The rest stays queued and
                    the next run picks up where this one stops.
                  </p>
                )}

                {plan?.cappedByBudget && (
                  <p className="text-amber-800">
                    Your monthly budget only covers {fmt(plan.searches)} of{' '}
                    {fmt(estimate.total_town_trades)} searches. Raise the budget
                    in Settings, or run this again next month.
                  </p>
                )}

                {plan?.searches === 0 && (
                  <p className="text-ink-700">
                    Nothing to search with these settings — either everything
                    selected is already done, or the budget is spent.
                  </p>
                )}

                {/* The over-free-tier warning. Deliberately not a blocker: the
                    business needs to be able to exceed 1,000 in a month. It
                    just must never happen by accident. */}
                {plan?.billable != null && plan.billable > 0 && (
                  <div className="rounded-lg border border-amber-300 bg-amber-50 p-3">
                    <p className="font-medium text-amber-900">
                      This run goes past the free 1,000 searches.
                    </p>
                    <p className="mt-1 text-amber-800">
                      Google gives {fmt(estimate.budget.free_tier)} free searches
                      a month and you have used {fmt(estimate.budget.used)}.
                      About <strong className="nums">{fmt(plan.billable)}</strong>{' '}
                      of this run falls outside that, which Google bills at
                      roughly ${estimate.cost_per_query_usd.toFixed(3)} each —
                      about <strong>${(plan.cost ?? 0).toFixed(2)}</strong> on the card
                      attached to the Google Cloud project.
                    </p>
                    <p className="mt-1 text-amber-800">
                      That is allowed and sometimes worth it. Lower the target
                      above if you would rather stay free this month.
                    </p>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* A dead button with no explanation is the single most common way a
            tool becomes unusable by someone who did not build it. This says
            why, in their words, and offers the jump back to the step at
            fault. */}
        {blockedReason && (
          <div role="status"
               className="mt-4 flex items-start gap-2.5 rounded-lg border border-amber-300
                          bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
            <span aria-hidden className="mt-0.5 shrink-0 font-bold">!</span>
            <p>
              {blockedReason.text}
              {blockedReason.jump && (
                <>
                  {' '}
                  <a href={`#${blockedReason.jump}`}
                     className="font-medium underline hover:text-amber-950">
                    Take me there
                  </a>
                </>
              )}
            </p>
          </div>
        )}

        <div className="mt-5 flex items-center gap-3 border-t border-ink-100 pt-4">
          <Button
            onClick={() => { void start(); }}
            disabled={!isAdmin || starting || !plan || !plan.sized
                      || plan.searches === 0
                      || (estimate != null && !estimate.location_ok)}
            disabledReason={
              !isAdmin ? 'Only an admin can start a search.'
              : plan && !plan.sized
                // The mismatch state: a UI newer than the API it is talking to.
                ? 'The server did not size this run. The app and the API are '
                  + 'out of step — redeploy before starting anything.'
              : plan?.searches === 0
                ? 'Nothing to search with these settings.'
                : undefined}>
            {starting ? 'Starting…'
             : plan?.cost != null && plan.cost > 0
               ? `Start sourcing — $${plan.cost.toFixed(2)}`
               : 'Start sourcing'}
          </Button>
          {pricing && estimate != null && (
            <span className="text-xs text-ink-400">repricing…</span>
          )}

        </div>
      </Card>

      {measured?.searched === 0 && (
        <p className="text-xs text-ink-400">
          No searches recorded yet, so there is no measured yield to predict
          from. The first search is the one that tells you what the rest are
          worth.
        </p>
      )}
    </div>
  );
}

/**
 * A picture of the search area.
 *
 * Not a map. A real map means a tile provider, an API key, a per-view cost and
 * a third party watching where our customers search — all of that to show one
 * circle. This draws the circle: the place at the centre, the radius to scale
 * against a labelled ring, and scattered dots for the towns it will pick up.
 *
 * It answers the only question the control actually raises — "is 25 miles a
 * lot?" — and answers it in the same glance as the slider that sets it.
 *
 * The dots are positioned from a seeded hash of the place name, not at random,
 * so the picture does not reshuffle on every keystroke while you type. It is
 * decorative and marked aria-hidden; the sentence beneath carries the same
 * information for anyone not looking at it.
 */
function RadiusPreview({ place, region, radius, towns, resolved }: {
  place: string; region: string | null; radius: number;
  towns: number; resolved: boolean;
}) {
  if (!place) return null;

  // Deterministic scatter: same place, same picture, every render.
  let seed = 0;
  for (let i = 0; i < place.length; i++) seed = (seed * 31 + place.charCodeAt(i)) % 9973;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

  const R = 58;                       // outer ring radius in SVG units
  const dots = Array.from({ length: Math.min(14, Math.max(3, towns)) }, () => {
    // sqrt keeps the scatter even across the disc rather than clustered at
    // the centre, which is what a naive random radius produces.
    const d = Math.sqrt(rand()) * (R - 10);
    const a = rand() * Math.PI * 2;
    return { x: 70 + d * Math.cos(a), y: 70 + d * Math.sin(a) };
  });

  return (
    <div className="mt-4 flex items-center gap-4 rounded-xl border border-ink-200
                    bg-ink-50/60 p-3">
      <svg viewBox="0 0 140 140" width="112" height="112" aria-hidden
           className="shrink-0">
        <circle cx="70" cy="70" r={R} className="fill-brand-500/10 stroke-brand-400"
                strokeWidth="1.5" strokeDasharray="4 3" />
        <circle cx="70" cy="70" r={R * 0.5} className="fill-none stroke-brand-300"
                strokeWidth="1" strokeDasharray="2 4" />
        {resolved && dots.map((d, i) => (
          <circle key={i} cx={d.x} cy={d.y} r="2.5" className="fill-brand-500/60" />
        ))}
        <circle cx="70" cy="70" r="5" className="fill-brand-600" />
        <line x1="70" y1="70" x2={70 + R} y2="70"
              className="stroke-brand-500" strokeWidth="1" />
        <text x={70 + R / 2} y="64" textAnchor="middle"
              className="fill-brand-700 text-[9px] font-semibold">
          {radius} mi
        </text>
      </svg>

      <div className="min-w-0 text-sm">
        <p className="font-medium text-ink-900">
          {resolved
            ? <>Everything within {radius} miles of{' '}
                <span className="text-brand-700">{place}{region ? `, ${region}` : ''}</span></>
            : <>Looking for “{place}”…</>}
        </p>
        <p className="mt-0.5 text-xs text-ink-600">
          {!resolved
            ? 'Type a town name or a postcode.'
            : towns > 0
              ? `${towns} new ${towns === 1 ? 'market' : 'markets'} would be added — `
                + 'creating them is free, only searching them costs anything.'
              : 'You already cover every town in this circle.'}
        </p>
      </div>
    </div>
  );
}

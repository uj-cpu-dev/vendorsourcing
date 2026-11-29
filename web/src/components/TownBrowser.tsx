import { useCallback, useEffect, useState } from 'react';
import { api, qs } from '../api';
import type { Paged, Town, TownTrade } from '../types';
import { Empty, ErrorBox, Pill, Spinner, fmt } from './ui';

/**
 * The town browser, lifted out of the old Coverage page.
 *
 * Search setup moved to New Search; this is the OTHER half of what Coverage
 * did — inspecting and pausing markets you already hold. That is maintenance,
 * not a daily task, so it lives in Settings.
 */
/**
 * A town's status, derived in ONE place.
 *
 * Order matters: paused wins over finished, because a paused town that
 * happens to be complete should still read as paused — that is the state
 * someone deliberately put it in.
 */
type TownStatus = 'paused' | 'complete' | 'partial' | 'untouched';

function townStatus(t: Town): TownStatus {
  if (t.skipped > 0 && t.pending === 0 && t.deferred === 0) return 'paused';
  if (t.town_trades > 0 && t.done === t.town_trades) return 'complete';
  if (t.done > 0) return 'partial';
  return 'untouched';
}

const STATUS_PILL: Record<TownStatus, { tone: 'neutral' | 'brand' | 'good' | 'accent'; label: string }> = {
  untouched: { tone: 'neutral', label: 'Never searched' },
  partial:   { tone: 'brand',   label: 'In progress' },
  complete:  { tone: 'good',    label: 'Finished' },
  paused:    { tone: 'accent',  label: 'Paused' },
};

const PROGRESS_TABS = [
  { id: 'any',       label: 'All' },
  { id: 'untouched', label: 'Never searched' },
  { id: 'partial',   label: 'In progress' },
  { id: 'complete',  label: 'Finished' },
  { id: 'skipped',   label: 'Paused' },
] as const;

type Progress = typeof PROGRESS_TABS[number]['id'];

/**
 * The town list, made navigable.
 *
 * "Never searched" is the default-adjacent view people actually need — it is
 * the answer to "where should the next search go", and with 500+ towns it is
 * not something you can eyeball.
 */
export default function TownBrowser({ isAdmin, onChanged }: {
  isAdmin: boolean; onChanged: () => void;
}) {
  const [progress, setProgress] = useState<Progress>('any');
  const [sort, setSort] = useState<'priority' | 'name' | 'population' | 'vendors'>('priority');
  const [q, setQ] = useState('');
  const [data, setData] = useState<Paged<Town> | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busyTown, setBusyTown] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<Paged<Town>>(
        `/api/towns${qs({ progress, sort, q, limit: 200 })}`));
    } catch (err) { setError(err); }
  }, [progress, sort, q]);

  useEffect(() => {
    // Debounced so typing in the filter is not one request per keystroke.
    const t = setTimeout(() => { void load(); }, 200);
    return () => clearTimeout(t);
  }, [load]);

  async function setActive(town: Town, active: boolean) {
    setBusyTown(town.id); setError(null);
    try {
      await api(`/api/towns/${town.id}`, { method: 'PATCH', body: { active } });
      await load(); onChanged();
    } catch (err) { setError(err); }
    finally { setBusyTown(null); }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1">
          {PROGRESS_TABS.map((t) => (
            <button key={t.id} onClick={() => setProgress(t.id)}
              className={`rounded px-2.5 py-1 text-xs font-medium transition ${
                progress === t.id ? 'bg-ink-100 text-ink-900'
                                  : 'text-ink-600 hover:bg-ink-50'}`}>
              {t.label}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a town…"
                 className="w-36 rounded-md border border-ink-200 px-2.5 py-1 text-sm
                            focus:border-ink-400 focus:outline-none" />
          <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}
                  className="rounded-md border border-ink-200 px-2 py-1 text-sm">
            <option value="priority">Priority</option>
            <option value="vendors">Most vendors</option>
            <option value="population">Population</option>
            <option value="name">Name</option>
          </select>
        </div>
      </div>

      {error != null && <ErrorBox error={error} onRetry={() => void load()} />}

      {!data ? <Spinner label="Loading…" />
        : data.rows.length === 0 ? <Empty>No towns match.</Empty> : (
        <>
          <div className="max-h-[28rem] overflow-y-auto rounded-md border border-ink-100">
            <table className="w-full text-left text-sm">
              <thead className="sticky top-0 bg-white text-xs uppercase tracking-wide text-ink-400">
                <tr>
                  <th className="px-3 py-2">Town</th>
                  <th>Status</th>
                  <th>Population</th><th>Homes</th>
                  <th>Searched</th><th>Vendors</th>
                  <th className="px-3" />
                </tr>
              </thead>
              <tbody className="nums">
                {data.rows.map((t) => (
                  <TownRow key={t.id} town={t} isAdmin={isAdmin}
                           expanded={expanded === t.id}
                           busy={busyTown === t.id}
                           onExpand={() => setExpanded(expanded === t.id ? null : t.id)}
                           onSetActive={setActive} />
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-ink-400">
            Showing {fmt(data.rows.length)} of {fmt(data.total)} towns.
          </p>
        </>
      )}
    </div>
  );
}

function TownRow({ town, isAdmin, expanded, busy, onExpand, onSetActive }: {
  town: Town; isAdmin: boolean; expanded: boolean; busy: boolean;
  onExpand: () => void; onSetActive: (t: Town, active: boolean) => void;
}) {
  const [trades, setTrades] = useState<TownTrade[] | null>(null);

  useEffect(() => {
    if (!expanded || trades) return;
    void api<TownTrade[]>(`/api/towns/${town.id}/trades`).then(setTrades, () => setTrades([]));
  }, [expanded, trades, town.id]);

  const status = townStatus(town);
  const paused = status === 'paused';

  return (
    <>
      <tr className={`border-t border-ink-100 ${paused ? 'opacity-60' : ''}`}>
        <td className="px-3 py-1.5">
          <button onClick={onExpand} className="text-left hover:underline">
            <span className="font-medium">{town.city}</span>
            <span className="ml-1.5 text-ink-400">{town.state_code}</span>
          </button>
          {/* The border-market fix, made visible: a town whose ring crosses a
              state line keeps contractors from both sides. */}
          {town.allowed_states.length > 1 && (
            <span className="ml-1.5 rounded bg-ink-100 px-1.5 py-0.5 text-[10px] text-ink-600">
              {town.allowed_states.join('+')}
            </span>
          )}
        </td>
        <td className="py-1.5">
          <Pill tone={STATUS_PILL[status].tone} dot>
            {STATUS_PILL[status].label}
          </Pill>
        </td>
        <td className="text-ink-600">{town.population ? fmt(town.population) : '—'}</td>
        <td>{town.property_count > 0
          ? <span className="font-medium text-emerald-700">{fmt(town.property_count)}</span>
          : <span className="text-ink-400">—</span>}</td>
        <td className="text-ink-600">{fmt(town.done)} / {fmt(town.town_trades)}</td>
        <td>{town.vendors > 0 ? fmt(town.vendors) : <span className="text-ink-400">—</span>}</td>
        <td className="px-3 text-right">
          {isAdmin && (
            <button disabled={busy}
                    onClick={() => onSetActive(town, paused)}
                    className="text-xs text-ink-600 underline hover:text-ink-900 disabled:opacity-40">
              {busy ? '…' : paused ? 'Resume' : 'Pause'}
            </button>
          )}
        </td>
      </tr>
      {expanded && (
        <tr className="border-t border-ink-100 bg-ink-50/50">
          <td colSpan={7} className="px-3 py-3">
            {!trades ? <Spinner label="Loading trades…" />
              : trades.length === 0 ? <Empty>No trades queued.</Empty> : (
              <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2 lg:grid-cols-3">
                {trades.map((tr) => (
                  <div key={tr.trade_id} className="flex items-baseline gap-2 text-xs">
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      tr.status === 'done'     ? 'bg-emerald-500'
                      : tr.status === 'deferred' ? 'bg-blue-400'
                      : tr.status === 'skipped'  ? 'bg-amber-400'
                      : tr.status === 'failed'   ? 'bg-red-500'
                      : 'bg-ink-200'}`} />
                    <span className="flex-1 truncate">{tr.label}</span>
                    <span className="nums text-ink-600">
                      {tr.vendors > 0 ? `${tr.vendors} vendors` : '—'}
                    </span>
                    <span className="nums w-14 text-right text-emerald-700">
                      {tr.contactable > 0 ? `${tr.contactable} email` : ''}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <p className="mt-2 text-xs text-ink-400">
              Green = finished · blue = shallow pass done, can go deeper ·
              grey = not searched yet · amber = paused
            </p>
          </td>
        </tr>
      )}
    </>
  );
}

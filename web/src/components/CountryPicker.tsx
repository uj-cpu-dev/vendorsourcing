import { useEffect, useState } from 'react';
import { api } from '../api';
import type { Country, Trade } from '../types';
import { Button, ErrorBox, Pill, Spinner } from './ui';

/**
 * The account's country.
 *
 * Account-level, not per user, and the screen says so — two people in one org
 * seeing different words for the same contractor would be worse than either of
 * them seeing the wrong word.
 *
 * Changing it renames trades and relabels postcode fields. It does NOT move
 * any data, and it does not make a country's postcodes resolvable — that is
 * Task 3.2, and the picker says which countries are ready rather than letting
 * someone pick Germany and watch coverage silently fail.
 */
export default function CountryPicker({ isAdmin, onChanged }: {
  isAdmin: boolean;
  /** Fired after the country actually saves, so the summary above does not go
   *  on stating the old one. */
  onChanged?: () => void;
}) {
  const [countries, setCountries] = useState<Country[] | null>(null);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState<string | null>(null);

  async function load() {
    try {
      const [c, t] = await Promise.all([
        api<Country[]>('/api/countries'),
        api<Trade[]>('/api/trades'),
      ]);
      setCountries(c); setTrades(t);
    } catch (err) { setError(err); }
  }
  useEffect(() => { void load(); }, []);

  const current = countries?.find((c) => c.selected);
  const target = countries?.find((c) => c.code === preview) ?? current;

  async function commit(code: string) {
    setBusy(true); setError(null);
    try {
      const r = await api<{ name: string; note?: string }>('/api/settings/country', {
        method: 'PUT', body: { country: code },
      });
      setSaved(r.note ?? `Trade names are now ${r.name}.`);
      setPreview(null);
      await load();
      onChanged?.();
    } catch (err) { setError(err); }
    finally { setBusy(false); }
  }

  if (!countries) return <Spinner label="Loading…" />;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="font-semibold">Country</h2>
        <p className="mt-1 text-sm text-ink-600">
          Sets what trades are called and how addresses are labelled. This
          applies to the whole account, not just you.
        </p>
      </div>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {countries.map((c) => {
          const active = (preview ?? current?.code) === c.code;
          return (
            <button key={c.code}
              onClick={() => c.active && setPreview(c.code)}
              disabled={!c.active}
              aria-pressed={active}
              title={c.active ? undefined : 'Not available yet'}
              className={`rounded-lg border p-3 text-left transition
                          disabled:cursor-not-allowed disabled:opacity-40 ${
                active ? 'border-brand-500 bg-brand-50 ring-1 ring-brand-500'
                       : 'border-ink-200 bg-white hover:border-brand-200'}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{c.name}</span>
                {c.selected && <Pill tone="brand">current</Pill>}
              </div>
              <p className="nums mt-1 text-xs text-ink-600">
                {c.postcode_label} · {c.postcode_example}
              </p>
              {!c.geonames_ready && c.active && (
                <p className="mt-1 text-[11px] text-amber-700">
                  postcode lookup not loaded
                </p>
              )}
            </button>
          );
        })}
      </div>

      {/* What actually changes, before it changes. Renaming twenty trades is
          not something anyone should confirm blind. */}
      {target && preview && preview !== current?.code && (
        <div className="rounded-lg border border-ink-200 bg-ink-50 p-4">
          <p className="text-sm font-medium">
            Switching to {target.name} would rename these trades:
          </p>
          <ul className="mt-2 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            {trades.slice(0, 8).map((t) => (
              <li key={t.trade_key} className="flex items-baseline gap-2">
                <span className="text-ink-400 line-through">{t.label}</span>
                <span aria-hidden className="text-ink-400">→</span>
                <span className="font-medium">{t.trade_key}</span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-ink-600">
            Contractors already found keep their data — only the words change.
            {!target.geonames_ready && (
              <> Postcode lookup for {target.name} is not loaded yet, so adding
                 new coverage there will not resolve until Task 3.2.</>
            )}
          </p>

          <div className="mt-3 flex items-center gap-2">
            <Button onClick={() => commit(target.code)}
                    disabled={!isAdmin || busy}
                    disabledReason={!isAdmin ? 'Changing the country is admin-only.' : undefined}>
              {busy ? <Spinner label="Switching…" /> : `Switch to ${target.name}`}
            </Button>
            <Button variant="secondary" onClick={() => setPreview(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {error != null && <ErrorBox error={error} />}
      {saved && (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2
                      text-sm text-emerald-900">{saved}</p>
      )}

      {/* The dictionary, so it is inspectable rather than a black box. */}
      <details className="text-sm">
        <summary className="cursor-pointer text-ink-600 hover:text-ink-900">
          What we call each trade in {current?.name ?? 'this country'}
        </summary>
        <div className="mt-2 grid gap-x-6 gap-y-1 border-l-2 border-ink-100 pl-4
                        sm:grid-cols-2 lg:grid-cols-3">
          {trades.map((t) => (
            <div key={t.trade_key} className="text-sm">
              <span className="font-medium">{t.label}</span>
              {t.aliases && t.aliases.length > 0 && (
                <span className="ml-1.5 text-xs text-ink-400">
                  also: {t.aliases.join(', ')}
                </span>
              )}
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}

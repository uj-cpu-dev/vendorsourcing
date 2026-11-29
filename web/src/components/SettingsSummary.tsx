import { useEffect, useState, type ReactNode } from 'react';
import { CalendarClock, Globe, Map, ShieldCheck } from 'lucide-react';
import { api } from '../api';
import type { Paged, Town } from '../types';
import { TINT_CARD, TINT_DISC, type Tint } from './kit';

/**
 * What Settings currently adds up to, in four tinted cards.
 *
 * Settings was three tall white panels of controls with no summary at the
 * top, so answering "what country are we in, how long do we keep addresses,
 * how many markets are live" meant reading three forms. Every other tab in
 * the product opens with its headline numbers; this one opening with a
 * fieldset is the inconsistency, not the colour.
 *
 * The cards are read-only on purpose. They say what the state IS; the panels
 * below change it. A tile that both reports and edits is how someone changes
 * a retention policy while meaning to check one.
 */

interface Privacy {
  retention_days: number;
  would_delete: number;
  lawful_basis: string;
  country: { code: string; name: string } | null;
  gdpr_applies: boolean;
}

interface Tile {
  tint: Tint;
  icon: ReactNode;
  label: string;
  value: string;
  hint: string;
}

const DASH = '—';

export default function SettingsSummary({ version }: {
  /** Bumped by the parent when a panel below changes something, so the cards
   *  do not sit there stating the old country after you switch it. */
  version: number;
}) {
  const [p, setP] = useState<Privacy | null>(null);
  const [towns, setTowns] = useState<{ total: number; live: number } | null>(null);

  useEffect(() => {
    void api<Privacy>('/api/privacy').then(setP, () => {});
    // `limit=500` is the endpoint's cap and `total` is the real count, so this
    // is one request whether the org holds twelve markets or twelve hundred.
    void api<Paged<Town>>('/api/towns?limit=500&sort=priority').then(
      (r) => setTowns({
        total: r.total,
        live: r.rows.filter((t) => t.pending > 0 || t.deferred > 0).length,
      }),
      () => {});
  }, [version]);

  const tiles: Tile[] = [
    {
      tint: 'mint',
      icon: <Globe size={16} aria-hidden />,
      label: 'Country',
      value: p?.country?.name ?? DASH,
      hint: p?.country ? `Searches run in ${p.country.code}` : 'not set',
    },
    {
      tint: 'sky',
      icon: <Map size={16} aria-hidden />,
      label: 'Markets',
      value: towns ? towns.total.toLocaleString('en-US') : DASH,
      hint: towns
        ? towns.live > 0
          ? `${towns.live.toLocaleString('en-US')} with work still queued`
          : 'all searched — add more to keep going'
        : ' ',
    },
    {
      tint: 'amber',
      icon: <CalendarClock size={16} aria-hidden />,
      label: 'Keep addresses',
      value: p ? (p.retention_days === 0 ? 'Forever' : `${p.retention_days} days`) : DASH,
      // The number that matters about a retention policy is what it is about
      // to delete, not the policy itself.
      hint: p
        ? p.would_delete > 0
          ? `${p.would_delete.toLocaleString('en-US')} would go now`
          : 'nothing due for deletion'
        : ' ',
    },
    {
      tint: 'rose',
      icon: <ShieldCheck size={16} aria-hidden />,
      label: 'Data protection',
      value: p ? (p.gdpr_applies ? 'GDPR applies' : 'US only') : DASH,
      hint: p ? `Lawful basis: ${p.lawful_basis}` : ' ',
    },
  ];

  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      {tiles.map((t) => (
        <div key={t.label}
             className={`rounded-2xl border px-4 py-3.5 ${TINT_CARD[t.tint]}`}>
          <div className="flex items-center gap-2.5">
            <span aria-hidden
                  className={`flex h-8 w-8 shrink-0 items-center justify-center
                              rounded-full text-white ${TINT_DISC[t.tint]}`}>
              {t.icon}
            </span>
            <span className="truncate text-[11px] font-medium uppercase
                             tracking-[0.04em] text-ink-500">
              {t.label}
            </span>
          </div>
          <p className="nums mt-2.5 truncate text-[20px] font-bold leading-none
                        text-ink-900"
             title={t.value}>
            {t.value}
          </p>
          <p className="mt-1.5 truncate text-[11px] text-ink-500" title={t.hint}>
            {t.hint}
          </p>
        </div>
      ))}
    </div>
  );
}

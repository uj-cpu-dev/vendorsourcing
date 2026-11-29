import { useEffect, useState } from 'react';
import { Newspaper, Search, UserCheck, Bot, StickyNote } from 'lucide-react';
import { api } from '../api';
import type { FeedItem } from '../types';
import { Panel } from './AppShell';
import { Spinner } from './ui';
import { EmptyState } from './kit';
import { statusOf } from '../lib/vocab';

/**
 * What has happened lately, across the whole org.
 *
 * Reads `vendor_activity`, which migration 028 has been filling since it
 * shipped — so this shows real history from before the feed existed, rather
 * than starting empty and filling up over the next fortnight. That is the
 * payoff for recording the events at the point they happen instead of building
 * the display first.
 *
 * Times are relative ("2h ago") because on a feed the useful question is "is
 * this fresh" rather than "what o'clock was it". The exact timestamp is in the
 * title attribute for when it matters.
 */

/**
 * An icon per kind, not a coloured dot.
 *
 * With one kind of event a dot was enough. With five, the eye needs to sort
 * "a search finished" from "someone was emailed" before reading either, and
 * shape does that faster than hue — and works for the ~8% who cannot separate
 * the teal/green pair we lean on.
 */
const KIND: Record<FeedItem['kind'], { Icon: typeof Search; chip: string }> = {
  search: { Icon: Search,     chip: 'bg-brand-50 text-brand-600' },
  news:   { Icon: Newspaper,  chip: 'bg-ink-100 text-ink-500' },
  status: { Icon: UserCheck,  chip: 'bg-ok-50 text-ok-700' },
  note:   { Icon: StickyNote, chip: 'bg-warn-50 text-warn-700' },
  worker: { Icon: Bot,        chip: 'bg-bad-50 text-bad-700' },
};

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 604800) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

export default function ActivityFeed({ onOpen }: {
  /** Clicking an entry opens that contractor. A feed you cannot act on is
   *  decoration. */
  onOpen?: (vendorId: string) => void;
}) {
  const [items, setItems] = useState<FeedItem[] | null>(null);

  useEffect(() => {
    const load = () => {
      void api<FeedItem[]>('/api/activity?limit=20').then(setItems, () => {});
    };
    load();
    // A minute. These are human actions, not machine events — polling faster
    // would spend requests to show the same list.
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, []);

  return (
    <Panel title="Recent activity" hint="Across your whole team">
      {!items ? <Spinner label="Loading…" />
        : items.length === 0 ? (
          <EmptyState
            icon={<Search size={18} aria-hidden />}
            title="Nothing has happened yet"
            body="Searches, new market stories and contractors you email will all appear here." />
        ) : (
          /* The card owns its overflow.
             Without a bound this list grew without limit and pushed the whole
             page taller — one card hijacking the page scroll. `max-h` plus
             `overflow-y-auto` keeps it inside its own box; `pr-1` leaves room
             for the scrollbar so the text does not shift when it appears. */
          <ol className="thin-scroll max-h-[420px] space-y-3 overflow-y-auto pr-1">
            {items.map((a) => {
              const k = KIND[a.kind] ?? KIND.status;
              const { Icon } = k;

              // Events recorded with a title render it verbatim. Per-vendor
              // events predate that column and are still assembled here — and
              // rendering the stored text where it exists is what lets a sixth
              // kind be added server-side without touching this file.
              const to = statusOf(a.to_status);
              const headline = a.title ?? (
                a.kind === 'note' ? 'Note added' : null);

              return (
                <li key={a.id} className="flex gap-3">
                  <span aria-hidden
                        className={`mt-0.5 flex h-7 w-7 shrink-0 items-center
                                    justify-center rounded-lg ${k.chip}`}>
                    <Icon size={13} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] leading-snug text-ink-800">
                      {a.vendor && onOpen ? (
                        <button onClick={() => onOpen(a.vendor_id!)}
                                className="font-medium text-ink-900 underline-offset-2
                                           hover:text-brand-700 hover:underline">
                          {a.vendor}
                        </button>
                      ) : a.vendor ? (
                        <span className="font-medium text-ink-900">{a.vendor}</span>
                      ) : null}

                      {headline ? (
                        <span className={a.vendor ? '' : 'font-medium text-ink-900'}>
                          {a.vendor ? ` — ${headline}` : headline}
                        </span>
                      ) : (
                        <> — {a.from_status ? 'moved to' : 'set to'}{' '}
                          <span className="font-medium">{to.label}</span></>
                      )}
                    </p>

                    {(a.detail || (a.kind === 'note' && a.note)) && (
                      <p className="mt-0.5 truncate text-[12px] text-ink-500">
                        {a.detail ?? `“${a.note}”`}
                      </p>
                    )}

                    <p className="mt-0.5 text-[11px] text-ink-400"
                       title={new Date(a.at).toLocaleString()}>
                      {a.actor} · {ago(a.at)}
                    </p>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
    </Panel>
  );
}

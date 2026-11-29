import { useCallback, useEffect, useState } from 'react';
import { GripVertical, Star } from 'lucide-react';
import { api, qs } from '../api';
import type { BoardCount, Paged, Vendor } from '../types';
import { ErrorBox, Spinner, fmt } from './ui';
import { STATUSES, STATUS_DOT, TRADE_CLASS, tradeColour } from '../lib/vocab';

/**
 * The pipeline, as columns you can drag between.
 *
 * The table answers "who have we got"; this answers "where is everyone up to",
 * which is a different question and a much harder one to read off a list of
 * 337 rows. Moving a card is also the least ambiguous way to change a status
 * that exists — you are physically putting it somewhere.
 *
 * Three decisions worth recording:
 *
 * COUNTS COME FROM THE SERVER, CARDS DO NOT. Each column shows the true total
 * for the whole org, but loads only the first 25 cards. A board that fetched
 * every contractor would pull 337 rows on open and thousands later. The count
 * and the card list disagreeing is not a bug — the column header says "25 of
 * 180 shown" and means it.
 *
 * NATIVE HTML5 DRAG AND DROP, no library. It is quirky, but it is 40 lines
 * instead of a 30 kB dependency, it works with the OS's own drag affordances,
 * and — the part libraries usually skip — every card also carries a keyboard
 * menu, because drag and drop is unusable without a mouse and a board only
 * reachable by mouse is a board half the people cannot use.
 *
 * OPTIMISTIC, WITH A REAL UNDO. The card moves the instant you drop it and the
 * request follows. If it fails the card goes back and says so. Waiting for a
 * round trip before moving makes dragging feel broken.
 */

const PAGE = 25;

type Cards = Record<string, Vendor[]>;

export default function Board({ isAdmin, onOpen }: {
  isAdmin: boolean;
  /** Clicking a card opens the same drawer the table uses. */
  onOpen: (vendorId: string) => void;
}) {
  const [counts, setCounts] = useState<BoardCount[]>([]);
  const [cards, setCards] = useState<Cards>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [undo, setUndo] = useState<{ id: string; from: string; name: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const [c, ...lists] = await Promise.all([
        api<BoardCount[]>('/api/vendors/board'),
        ...STATUSES.map((s) => api<Paged<Vendor>>(
          `/api/vendors${qs({ status: s.id, dedupe: true, include: 'all',
                              limit: PAGE, sort: 'rank' })}`)),
      ]);
      setCounts(c);
      const next: Cards = {};
      STATUSES.forEach((s, i) => { next[s.id] = lists[i]?.rows ?? []; });
      setCards(next);
    } catch (err) { setError(err); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const countOf = (id: string) => counts.find((c) => c.status === id)?.n ?? 0;

  /** Move one card, optimistically, with the old position kept for undo. */
  async function move(vendorId: string, from: string, to: string) {
    if (from === to) return;
    const card = cards[from]?.find((v) => v.id === vendorId);
    if (!card) return;

    setCards((prev) => ({
      ...prev,
      [from]: (prev[from] ?? []).filter((v) => v.id !== vendorId),
      [to]: [{ ...card, outreach_status: to }, ...(prev[to] ?? [])],
    }));
    setCounts((prev) => prev.map((c) =>
      c.status === from ? { ...c, n: c.n - 1 }
      : c.status === to ? { ...c, n: c.n + 1 } : c));
    setUndo({ id: vendorId, from, name: card.name });

    try {
      await api(`/api/vendors/${vendorId}/outreach`, {
        method: 'PATCH', body: { status: to },
      });
    } catch (err) {
      setError(err);
      void load();                       // put the board back to the truth
      setUndo(null);
    }
  }

  if (loading) return <div className="py-12 text-center"><Spinner label="Loading board…" /></div>;

  return (
    <div className="space-y-3">
      {error != null && <ErrorBox error={error} onRetry={() => void load()} />}

      {undo && (
        <div role="status"
             className="flex items-center gap-3 rounded-lg bg-ink-900 px-4 py-2 text-sm
                        text-white motion-safe:animate-[slideDown_200ms_ease-out]">
          <span className="truncate">Moved {undo.name}</span>
          <button
            onClick={() => {
              const u = undo;
              setUndo(null);
              // Write the old status back and reload, rather than reversing
              // the local move. The card's current column is whatever the
              // last write made it, and only the server knows that for sure.
              void api(`/api/vendors/${u.id}/outreach`, {
                method: 'PATCH', body: { status: u.from },
              }).then(() => load(), setError);
            }}
            className="ml-auto rounded-md px-2.5 py-1 text-xs font-semibold underline
                       hover:bg-white/15">
            Undo
          </button>
          <button onClick={() => setUndo(null)} aria-label="Dismiss"
                  className="rounded-md px-2 py-1 text-xs hover:bg-white/15">
            Dismiss
          </button>
        </div>
      )}

      <div className="flex gap-3 overflow-x-auto pb-3">
        {STATUSES.map((st) => {
          const list = cards[st.id] ?? [];
          const total = countOf(st.id);
          return (
            <section
              key={st.id}
              onDragOver={(e) => {
                if (!dragging || !isAdmin) return;
                e.preventDefault();                 // required to allow a drop
                setOver(st.id);
              }}
              onDragLeave={() => setOver((o) => (o === st.id ? null : o))}
              onDrop={(e) => {
                e.preventDefault();
                const from = e.dataTransfer.getData('text/status');
                const id = e.dataTransfer.getData('text/vendor');
                setOver(null); setDragging(null);
                if (id && from) void move(id, from, st.id);
              }}
              aria-label={`${st.label}, ${total} contractors`}
              className={`flex w-72 shrink-0 flex-col rounded-xl border transition ${
                over === st.id
                  ? 'border-brand-400 bg-brand-50 ring-2 ring-brand-300'
                  : 'border-ink-200 bg-ink-50/60'}`}>

              <header className="flex items-center gap-2 border-b border-ink-200 px-3 py-2.5">
                <span aria-hidden className={`h-2.5 w-2.5 shrink-0 rounded-full ${STATUS_DOT[st.tone]}`} />
                <h3 className="truncate text-sm font-semibold text-ink-900">{st.label}</h3>
                <span className="nums ml-auto rounded-full bg-white px-2 py-0.5 text-xs
                                 font-semibold text-ink-700 ring-1 ring-ink-200">
                  {fmt(total)}
                </span>
              </header>

              <div className="flex-1 space-y-2 overflow-y-auto p-2"
                   style={{ maxHeight: '60vh' }}>
                {list.length === 0 && (
                  <p className="px-2 py-6 text-center text-xs text-ink-400">
                    Nobody here yet
                  </p>
                )}

                {list.map((v) => (
                  <article
                    key={v.id}
                    draggable={isAdmin}
                    onDragStart={(e) => {
                      e.dataTransfer.setData('text/vendor', v.id);
                      e.dataTransfer.setData('text/status', st.id);
                      e.dataTransfer.effectAllowed = 'move';
                      setDragging(v.id);
                    }}
                    onDragEnd={() => { setDragging(null); setOver(null); }}
                    className={`group rounded-lg border border-ink-200 bg-white p-2.5 shadow-sm
                                transition ${isAdmin ? 'cursor-grab active:cursor-grabbing' : ''}
                                ${dragging === v.id ? 'opacity-40' : 'hover:shadow-md'}`}>
                    <div className="flex items-start gap-1.5">
                      {isAdmin && (
                        <GripVertical size={13} aria-hidden
                                      className="mt-0.5 shrink-0 text-ink-300
                                                 group-hover:text-ink-500" />
                      )}
                      <button onClick={() => onOpen(v.id)}
                              className="min-w-0 flex-1 text-left">
                        <span className="block truncate text-sm font-medium text-ink-900
                                         hover:text-brand-700">
                          {v.name}
                        </span>
                      </button>
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-[19px]">
                      {v.trade_label && (
                        <span className={`truncate rounded-full border px-1.5 py-px text-[10px]
                                          font-medium ${TRADE_CLASS[tradeColour(v.trade_key)]}`}>
                          {v.trade_label}
                        </span>
                      )}
                      {v.rating && (
                        <span className="nums inline-flex items-center gap-0.5 text-[10px]
                                         text-ink-500">
                          <Star size={9} className="fill-amber-400 text-amber-400" aria-hidden />
                          {Number(v.rating).toFixed(1)}
                        </span>
                      )}
                    </div>

                    {/* The keyboard path. Drag and drop cannot be operated
                        without a pointer, so every card also has a plain
                        select — same action, reachable by Tab. */}
                    {isAdmin && (
                      <label className="mt-2 block pl-[19px]">
                        <span className="sr-only">Move {v.name} to another stage</span>
                        <select
                          value={st.id}
                          onChange={(e) => void move(v.id, st.id, e.target.value)}
                          className="w-full rounded-md border border-ink-200 bg-white px-1.5
                                     py-1 text-[11px] text-ink-600 opacity-0 transition
                                     focus:opacity-100 group-hover:opacity-100">
                          {STATUSES.map((s) => (
                            <option key={s.id} value={s.id}>Move to {s.label}</option>
                          ))}
                        </select>
                      </label>
                    )}
                  </article>
                ))}

                {total > list.length && (
                  <p className="px-2 pt-1 text-center text-[11px] text-ink-400">
                    Showing {fmt(list.length)} of {fmt(total)}
                  </p>
                )}
              </div>
            </section>
          );
        })}
      </div>

      <p className="text-xs text-ink-500">
        Drag a card to move someone along, or use the dropdown on a card if you
        prefer the keyboard. Each column shows the first {PAGE}; the number in
        the corner is the real total.
      </p>
    </div>
  );
}


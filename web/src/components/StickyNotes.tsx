import { useEffect, useRef, useState } from 'react';
import { Check, Plus, Trash2, Undo2 } from 'lucide-react';
import { api } from '../api';
import type { Note } from '../types';
import { Panel } from './AppShell';
import { ErrorBox, Spinner } from './ui';

/**
 * The scratchpad.
 *
 * Shared across the org, not private. A private list is a text file; the point
 * of putting one here is that a colleague reads "chasing Snyder Tuesday"
 * before chasing them as well. The author's name is shown for the same reason.
 *
 * Two things it does that most to-do widgets do not:
 *
 * DELETE IS UNDOABLE for ten seconds. Notes are small and easy to remove by
 * accident, and a confirmation dialogue on every one would be worse than the
 * mistake it prevents. The row vanishes, an undo bar appears, and the actual
 * DELETE only fires when the window closes.
 *
 * DONE NOTES SINK, they do not disappear. Ticking something off should feel
 * like progress without destroying the record of what you did — and a note
 * that vanishes on tick cannot be un-ticked when you realise you were wrong.
 */

const TINT: Record<Note['colour'], string> = {
  yellow: 'bg-amber-50 border-amber-200',
  teal:   'bg-teal-50 border-teal-200',
  coral:  'bg-red-50 border-red-200',
  violet: 'bg-violet-50 border-violet-200',
};
const SWATCH: Record<Note['colour'], string> = {
  yellow: 'bg-amber-300', teal: 'bg-teal-300',
  coral: 'bg-red-300', violet: 'bg-violet-300',
};
const COLOURS: Note['colour'][] = ['yellow', 'teal', 'coral', 'violet'];

export default function StickyNotes() {
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [draft, setDraft] = useState('');
  const [colour, setColour] = useState<Note['colour']>('yellow');
  const [busy, setBusy] = useState(false);
  /** A note removed from view but not yet from the database. */
  const [pending, setPending] = useState<Note | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = () => {
    void api<Note[]>('/api/notes').then(setNotes, setError);
  };
  useEffect(load, []);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  async function add() {
    const body = draft.trim();
    if (!body) return;
    setBusy(true); setError(null);
    try {
      await api('/api/notes', { method: 'POST', body: { body, colour } });
      setDraft('');
      load();
    } catch (err) { setError(err); }
    finally { setBusy(false); }
  }

  async function toggle(n: Note) {
    // Optimistic: ticking a box that waits for a round trip feels broken.
    setNotes((prev) => prev?.map((x) => x.id === n.id
      ? { ...x, done_at: x.done_at ? null : new Date().toISOString() } : x) ?? null);
    try { await api(`/api/notes/${n.id}/toggle`, { method: 'POST' }); load(); }
    catch (err) { setError(err); load(); }
  }

  /** Hide now, delete in ten seconds, unless undone. */
  function remove(n: Note) {
    if (timer.current) clearTimeout(timer.current);
    // A second delete while one is pending commits the first — otherwise the
    // earlier note would be stranded, hidden but never actually removed.
    if (pending) void api(`/api/notes/${pending.id}`, { method: 'DELETE' }).catch(() => {});

    setNotes((prev) => prev?.filter((x) => x.id !== n.id) ?? null);
    setPending(n);
    timer.current = setTimeout(() => {
      void api(`/api/notes/${n.id}`, { method: 'DELETE' }).catch(() => {});
      setPending(null);
    }, 10_000);
  }

  function undo() {
    if (timer.current) clearTimeout(timer.current);
    setPending(null);
    load();                      // it was never deleted; just re-read the truth
  }

  const open = notes?.filter((n) => !n.done_at) ?? [];
  const done = notes?.filter((n) => n.done_at) ?? [];

  return (
    <Panel title="Notes" hint={notes ? `${open.length} open` : undefined}>
      {error != null && <ErrorBox error={error} onRetry={load} />}

      {/* --------------------------------------------------------- add */}
      <div className="mb-3">
        <div className="flex gap-1.5">
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void add(); }}
            maxLength={500}
            placeholder="Follow up with Snyder on Tuesday…"
            aria-label="Write a note"
            className="min-w-0 flex-1 rounded-lg border border-ink-200 bg-white px-2.5 py-1.5
                       text-sm placeholder:text-ink-300 focus:border-brand-400
                       focus:outline-none focus:ring-2 focus:ring-brand-400/30" />
          <button onClick={() => void add()} disabled={busy || draft.trim() === ''}
                  aria-label="Add this note"
                  className="shrink-0 rounded-lg bg-brand-600 px-2.5 text-white transition
                             hover:bg-brand-700 disabled:opacity-40">
            <Plus size={16} aria-hidden />
          </button>
        </div>

        <div className="mt-1.5 flex items-center gap-1.5">
          <span className="text-[11px] text-ink-400">Colour</span>
          {COLOURS.map((c) => (
            <button key={c} onClick={() => setColour(c)}
                    aria-label={`Use ${c}`} aria-pressed={colour === c}
                    className={`h-4 w-4 rounded-full transition ${SWATCH[c]} ${
                      colour === c ? 'ring-2 ring-ink-400 ring-offset-1' : 'opacity-60'}`} />
          ))}
        </div>
      </div>

      {/* ------------------------------------------------------- undo */}
      {pending && (
        <div role="status"
             className="mb-2 flex items-center gap-2 rounded-lg bg-ink-900 px-3 py-2
                        text-xs text-white">
          <span className="min-w-0 flex-1 truncate">Deleted “{pending.body}”</span>
          <button onClick={undo}
                  className="inline-flex shrink-0 items-center gap-1 font-semibold underline">
            <Undo2 size={12} aria-hidden /> Undo
          </button>
        </div>
      )}

      {/* ------------------------------------------------------ notes */}
      {!notes ? <Spinner label="Loading…" /> : (
        <div className="space-y-1.5">
          {open.length === 0 && done.length === 0 && (
            <p className="py-4 text-center text-xs text-ink-400">
              Nothing pinned yet. Notes here are shared with your team.
            </p>
          )}

          {open.map((n) => <Row key={n.id} n={n} onToggle={toggle} onRemove={remove} />)}

          {done.length > 0 && (
            <>
              <p className="pt-2 text-[11px] font-medium uppercase tracking-wide text-ink-400">
                Done ({done.length})
              </p>
              {done.map((n) => <Row key={n.id} n={n} onToggle={toggle} onRemove={remove} />)}
            </>
          )}
        </div>
      )}
    </Panel>
  );
}

function Row({ n, onToggle, onRemove }: {
  n: Note; onToggle: (n: Note) => void; onRemove: (n: Note) => void;
}) {
  const done = n.done_at !== null;
  return (
    <div className={`group flex items-start gap-2 rounded-xl border px-2.5 py-2 transition ${
      done ? 'border-ink-200 bg-ink-50/60' : TINT[n.colour]}`}>
      <button onClick={() => onToggle(n)}
              aria-label={done ? `Mark “${n.body}” as not done` : `Mark “${n.body}” as done`}
              aria-pressed={done}
              className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded
                          border transition ${
                done ? 'border-emerald-500 bg-emerald-500 text-white'
                     : 'border-ink-300 bg-white/70 hover:border-emerald-500'}`}>
        {done && <Check size={11} strokeWidth={3} aria-hidden />}
      </button>

      <div className="min-w-0 flex-1">
        <p className={`break-words text-xs leading-snug ${
          done ? 'text-ink-400 line-through' : 'text-ink-900'}`}>
          {n.body}
        </p>
        <p className="mt-0.5 text-[10px] text-ink-400">
          {n.author} · {new Date(n.created_at).toLocaleDateString()}
        </p>
      </div>

      <button onClick={() => onRemove(n)} aria-label={`Delete “${n.body}”`}
              className="shrink-0 rounded p-1 text-ink-300 opacity-0 transition
                         hover:bg-white/70 hover:text-red-600 focus:opacity-100
                         group-hover:opacity-100">
        <Trash2 size={13} aria-hidden />
      </button>
    </div>
  );
}

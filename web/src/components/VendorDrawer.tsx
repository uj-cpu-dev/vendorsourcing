import { useEffect, useRef, useState } from 'react';
import {
  Check, Copy, ExternalLink, Mail, Phone, Star, X,
} from 'lucide-react';
import { api } from '../api';
import type { VendorDetail } from '../types';
import { ConfidenceDots, ErrorBox, Spinner, fmt } from './ui';
import { CONFIDENCE, STATUSES, TRADE_CLASS, statusOf, tradeColour } from '../lib/vocab';

/**
 * Everything about one contractor, without leaving the list.
 *
 * A page navigation would lose the list's scroll position, its filters and any
 * selection — so checking one company's history costs you the state you built
 * up to find them. A panel keeps all of it.
 *
 * Three things it must get right, none of them visual:
 *
 *   1. It closes. Escape, the X, and the backdrop, all three.
 *   2. It traps focus while open, and gives it back on close. Without that a
 *      keyboard user tabs into the list behind the panel and cannot see where
 *      they are.
 *   3. It never invents. Every email we hold is listed with where it came
 *      from; the ones our MX check rejected are shown as rejected rather than
 *      hidden, because "we found this and it did not work" is useful and
 *      "there is nothing here" is not the same claim.
 */
export default function VendorDrawer({ vendorId, isAdmin, onClose, onChanged }: {
  vendorId: string;
  isAdmin: boolean;
  onClose: () => void;
  /** Fired after any write, so the list behind can refresh its row. */
  onChanged: () => void;
}) {
  const [v, setV] = useState<VendorDetail | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [notes, setNotes] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const restore = useRef<HTMLElement | null>(null);

  const load = () => {
    setError(null);
    void api<VendorDetail>(`/api/vendors/${vendorId}`).then((d) => {
      setV(d);
      setNotes(d.notes ?? '');
    }, setError);
  };
  useEffect(load, [vendorId]);

  useEffect(() => {
    restore.current = document.activeElement as HTMLElement;
    // Focus the panel itself, not its first control: landing on "Close" means
    // a stray Enter shuts the thing you just opened.
    panel.current?.focus();
    return () => restore.current?.focus?.();
  }, []);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onClose(); return; }
      if (e.key !== 'Tab' || !panel.current) return;
      const f = panel.current.querySelectorAll<HTMLElement>(
        'button, input, textarea, select, [href], [tabindex]:not([tabindex="-1"])');
      const first = f[0]; const last = f[f.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [onClose]);

  async function save(patch: Record<string, unknown>) {
    setSaving(true);
    try {
      await api(`/api/vendors/${vendorId}/outreach`, { method: 'PATCH', body: patch });
      onChanged();
      load();                       // pick up the new activity entry
    } catch (err) { setError(err); }
    finally { setSaving(false); }
  }

  const status = statusOf(v?.outreach_status);
  const rating = v?.rating ? Number(v.rating) : null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true"
         aria-label={v ? `Details for ${v.name}` : 'Contractor details'}>
      <div onClick={onClose}
           className="absolute inset-0 bg-ink-900/40 motion-safe:animate-[fadeIn_200ms_ease-out]" />

      <div ref={panel} tabIndex={-1}
           className="relative flex h-full w-full max-w-lg flex-col bg-white shadow-2xl
                      outline-none motion-safe:animate-[slideInRight_250ms_ease-out]">

        {/* ------------------------------------------------------- header */}
        <header className="flex items-start gap-3 border-b border-ink-200 px-5 py-4">
          {v && (
            <span aria-hidden
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl
                             bg-ink-100 text-sm font-semibold text-ink-600">
              {v.name.replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/)
                .slice(0, 2).map((w) => w[0] ?? '').join('').toUpperCase()}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-lg font-semibold text-ink-900">
              {v?.name ?? 'Loading…'}
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-ink-600">
              {v?.trade_label && (
                <span className={`rounded-full border px-2 py-0.5 font-medium
                                  ${TRADE_CLASS[tradeColour(v.trade_key)]}`}>
                  {v.trade_label}
                </span>
              )}
              {rating !== null && (
                <span className="nums inline-flex items-center gap-1">
                  <Star size={11} className="fill-amber-400 text-amber-400" aria-hidden />
                  {rating.toFixed(1)} · {fmt(v?.reviews)} reviews
                </span>
              )}
              {v?.city && <span>{v.city}, {v.state}</span>}
            </div>
          </div>
          <button onClick={onClose} aria-label="Close details"
                  className="-mr-1 -mt-1 shrink-0 rounded-lg p-1.5 text-ink-400 transition
                             hover:bg-ink-100 hover:text-ink-900">
            <X size={18} aria-hidden />
          </button>
        </header>

        {/* -------------------------------------------------------- body */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {error != null && <ErrorBox error={error} onRetry={load} />}
          {!v ? <Spinner label="Loading…" /> : (
            <div className="space-y-6">

              {/* --- quick actions. Real links, so they work with the OS. */}
              <div className="flex flex-wrap gap-2">
                {v.best_email && (
                  <a href={`mailto:${v.best_email}`}
                     className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-2
                                text-sm font-medium text-white transition hover:bg-brand-700">
                    <Mail size={14} aria-hidden /> Send email
                  </a>
                )}
                {v.phone && (
                  <a href={`tel:${v.phone.replace(/[^\d+]/g, '')}`}
                     className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200
                                px-3 py-2 text-sm font-medium transition hover:bg-ink-50">
                    <Phone size={14} aria-hidden /> Call
                  </a>
                )}
                {v.website && (
                  <a href={v.website} target="_blank" rel="noopener noreferrer nofollow"
                     className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200
                                px-3 py-2 text-sm font-medium transition hover:bg-ink-50">
                    <ExternalLink size={14} aria-hidden /> Website
                  </a>
                )}
              </div>

              {/* --- status */}
              <Section title="Where they are">
                <div className="flex flex-wrap gap-1.5">
                  {STATUSES.map((st) => {
                    const on = st.id === status.id;
                    return (
                      <button key={st.id} disabled={!isAdmin || saving}
                              onClick={() => void save({ status: st.id })}
                              title={st.help}
                              aria-pressed={on}
                              className={`rounded-full px-3 py-1.5 text-xs font-medium
                                          transition disabled:opacity-50 ${
                                on ? 'bg-ink-900 text-white'
                                   : 'bg-ink-100 text-ink-700 hover:bg-ink-200'}`}>
                        {st.label}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-2 text-xs text-ink-600">{status.help}</p>
              </Section>

              {/* --- every address, not just the best one */}
              <Section title={`Email addresses (${v.emails.length})`}>
                {v.emails.length === 0 ? (
                  <p className="text-sm text-ink-600">
                    {v.website
                      ? 'Their website has not been read yet. The helper gets to it on its own, at no cost.'
                      : 'No website on file, so there is nothing for us to read.'}
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {v.emails.map((e) => (
                      <li key={e.address}
                          className="rounded-lg border border-ink-200 px-3 py-2">
                        <div className="flex items-center gap-2">
                          <a href={`mailto:${e.address}`}
                             className="min-w-0 flex-1 truncate text-sm text-ink-900
                                        hover:text-brand-600 hover:underline">
                            {e.address}
                          </a>
                          <CopyButton text={e.address} />
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px]
                                        text-ink-500">
                          {e.confidence && (
                            <ConfidenceDots level={CONFIDENCE[e.confidence].dots}
                                            help={CONFIDENCE[e.confidence].help} />
                          )}
                          {e.kind && <span>{e.kind}</span>}
                          {/* An address we rejected is shown as rejected. Hiding
                              it would let someone re-find it and wonder why we
                              never listed it. */}
                          {e.mx_valid === false && (
                            <span className="font-medium text-red-600">
                              mail server rejected it
                            </span>
                          )}
                          {e.source_url && (
                            <a href={e.source_url} target="_blank"
                               rel="noopener noreferrer nofollow"
                               className="inline-flex items-center gap-0.5 underline
                                          hover:text-ink-800">
                              Source <ExternalLink size={9} aria-hidden />
                            </a>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>

              {/* --- notes */}
              <Section title="Notes">
                <textarea
                  value={notes}
                  disabled={!isAdmin}
                  onChange={(e) => setNotes(e.target.value)}
                  onBlur={() => { if (notes !== (v.notes ?? '')) void save({ notes }); }}
                  rows={3}
                  placeholder="What did they say? What did you agree?"
                  className="w-full rounded-lg border border-ink-200 px-3 py-2 text-sm
                             placeholder:text-ink-300 focus:border-brand-400 focus:outline-none
                             focus:ring-2 focus:ring-brand-400/30" />
                <p className="mt-1 text-[11px] text-ink-400">
                  Saves when you click away. Each edit is kept in the history below.
                </p>
              </Section>

              {/* --- history */}
              <Section title="History">
                {v.activity.length === 0 ? (
                  <p className="text-sm text-ink-600">
                    Nothing has happened yet. Changing the status or adding a
                    note will show up here.
                  </p>
                ) : (
                  <ol className="space-y-3 border-l border-ink-200 pl-4">
                    {v.activity.map((a) => (
                      <li key={a.id} className="relative">
                        <span aria-hidden
                              className="absolute -left-[21px] top-1.5 h-2 w-2 rounded-full
                                         bg-ink-300" />
                        <p className="text-sm text-ink-900">
                          {a.kind === 'status' ? (
                            a.from_status
                              ? <>Moved from <strong>{statusOf(a.from_status).label}</strong>{' '}
                                  to <strong>{statusOf(a.to_status).label}</strong></>
                              : <>Set to <strong>{statusOf(a.to_status).label}</strong></>
                          ) : (
                            <>Note: “{a.note}”</>
                          )}
                        </p>
                        <p className="mt-0.5 text-[11px] text-ink-400">
                          {a.actor} · {new Date(a.at).toLocaleString()}
                        </p>
                      </li>
                    ))}
                  </ol>
                )}
              </Section>

              {!v.qualified && v.reject_reason && (
                <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2
                              text-xs text-amber-900">
                  This one sits below your quality bar: {v.reject_reason}. It was
                  kept because finding it again would cost money — lower the bar
                  in Settings to bring it into the main list.
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-400">
        {title}
      </h3>
      {children}
    </section>
  );
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      onClick={() => void navigator.clipboard?.writeText(text).then(() => {
        setDone(true); setTimeout(() => setDone(false), 1400);
      })}
      aria-label={done ? 'Copied' : `Copy ${text}`}
      className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px]
                  font-medium transition ${
        done ? 'bg-emerald-50 text-emerald-700' : 'text-ink-500 hover:bg-ink-100'}`}>
      {done ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
      {done ? 'Copied' : 'Copy'}
    </button>
  );
}

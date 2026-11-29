import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { openStream } from '../sse';
import type { Job, JobDetailRow, JobProgressEvent, JobTownTrade, Paged } from '../types';
import { Bar, Button, Card, Empty, ErrorBox, Spinner, fmt } from './ui';

/**
 * A running (or just-finished) search, shown above the contractor list.
 *
 * Lives on the Contractors page rather than a tab of its own: the results land
 * in that list, so watching them arrive belongs in the same place.
 */
/**
 * Live progress.
 *
 * The stream is the source of truth while a job runs; the initial fetch just
 * fills the screen before the first tick arrives, so the panel is never blank.
 */
export default function JobProgress({ jobId, isAdmin, onDone, onClose }: {
  jobId: string; isAdmin: boolean; onDone: () => void; onClose: () => void;
}) {
  const [progress, setProgress] = useState<JobProgressEvent | null>(null);
  const [recent, setRecent] = useState<JobTownTrade[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [cancelling, setCancelling] = useState(false);
  const doneRef = useRef(false);

  useEffect(() => {
    doneRef.current = false;
    setProgress(null); setRecent([]); setError(null);

    // Prime the panel, and incidentally refresh the access token before the
    // stream opens — the stream sends the token once and cannot renew it.
    void api<Job>(`/api/jobs/${jobId}`).then(
      (j) => setProgress((p) => p ?? {
        ...j, done: 0, skipped: 0, total: j.town_trades ?? 0, recent: [],
      }),
      (err) => setError(err));

    const close = openStream<JobProgressEvent>(`/api/jobs/${jobId}/stream`, {
      onEvent(event, data) {
        if (event === 'error') { setError(new Error('This job could not be found.')); return; }
        setProgress(data);
        if (data.recent?.length) {
          // Newest first, de-duplicated: the server resends the last five on
          // every tick where the count moved.
          setRecent((prev) => {
            const seen = new Set<string>();
            return [...data.recent, ...prev]
              .filter((r) => {
                const key = `${r.city}|${r.trade}|${r.finished_at ?? ''}`;
                if (seen.has(key)) return false;
                seen.add(key); return true;
              })
              .slice(0, 40);
          });
        }
        if (event === 'done' && !doneRef.current) { doneRef.current = true; onDone(); }
      },
      onError: (err) => setError(err),
    });
    return close;
  }, [jobId, onDone]);

  async function cancel() {
    setCancelling(true);
    try { await api(`/api/jobs/${jobId}/cancel`, { method: 'POST', body: {} }); onDone(); }
    catch (err) { setError(err); }
    finally { setCancelling(false); }
  }

  const p = progress;
  const running = p?.status === 'running' || p?.status === 'pending';
  const done = p?.done ?? 0;
  const total = p?.total ?? 0;

  return (
    <Card
      title={running ? 'Search in progress' : 'Search finished'}
      subtitle={running
        ? 'Safe to leave this page — the worker keeps going and the numbers are on the server.'
        : undefined}
      actions={
        <div className="flex gap-2">
          {running && isAdmin && (
            <Button variant="danger" onClick={cancel} disabled={cancelling}>
              {cancelling ? <Spinner label="Cancelling…" /> : 'Cancel'}
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>Close</Button>
        </div>
      }
    >
      {error != null && <div className="mb-4"><ErrorBox error={error} /></div>}
      {!p ? <Spinner label="Connecting…" /> : (
        <div className="space-y-4">
          <div>
            <div className="mb-1.5 flex items-baseline justify-between text-sm">
              <span className="font-medium">
                {running ? <Spinner label={`${fmt(done)} of ${fmt(total)} town-trades`} />
                         : `${fmt(done)} of ${fmt(total)} town-trades`}
              </span>
              <span className="nums text-ink-600">
                {total > 0 ? Math.round((done / total) * 100) : 0}%
              </span>
            </div>
            <Bar value={done} max={total} tone={p.status === 'complete' ? 'good' : 'default'} />
          </div>

          <div className="grid gap-3 sm:grid-cols-4">
            <Mini label="Queries spent" value={fmt(p.queries_spent)}
                  sub={`of ${fmt(p.queries_granted)} reserved`} />
            <Mini label="Vendors kept" value={fmt(p.counts?.vendors_saved ?? 0)} />
            <Mini label="Places seen" value={fmt(p.counts?.places_returned ?? 0)} />
            <Mini label="Filtered out" value={fmt(p.counts?.filtered_out ?? 0)} />
          </div>

          {p.status === 'failed' && p.error && (
            <ErrorBox error={new Error(p.error)} />
          )}
          {p.status === 'cancelled' && (
            <p className="rounded-md border border-ink-200 bg-ink-50 px-4 py-2.5 text-sm text-ink-800">
              Cancelled after {fmt(p.done)} town-trade{p.done === 1 ? '' : 's'}.
              {p.skipped > 0 && ` ${fmt(p.skipped)} were skipped and went back in the queue.`}
              {' '}Unspent budget was returned to this month's allowance.
            </p>
          )}

          {running ? (
            <div>
              <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-ink-400">
                Towns as they finish
              </h3>
              {recent.length === 0 ? (
                <Empty>Waiting for the first town to finish…</Empty>
              ) : (
                <div className="max-h-72 overflow-y-auto rounded-md border border-ink-100">
                  <table className="w-full text-left text-sm">
                    <tbody className="nums">
                      {recent.map((r, i) => (
                        <tr key={`${r.city}-${r.trade}-${i}`}
                            className="border-b border-ink-100 last:border-0">
                          <td className="px-3 py-1.5">
                            <span className="font-medium">{r.city}</span>
                            <span className="ml-1.5 text-ink-400">{r.state_code}</span>
                          </td>
                          <td className="px-3 text-ink-600">{r.trade}</td>
                          <td className="px-3 text-right">
                            {r.qualified > 0
                              ? <span className="font-medium text-emerald-700">+{r.qualified}</span>
                              : <span className="text-ink-400">0</span>}
                          </td>
                          <td className="px-3 text-right text-xs text-ink-400">
                            {fmt(r.places_returned)} seen
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : (
            // Finished: the stream is gone, so read the full record from the
            // server rather than whatever this tab happened to witness.
            <JobBreakdown jobId={jobId} isAdmin={isAdmin} onDeepened={onDone} />
          )}

          {!running && p.status === 'complete' && (
            <p className="rounded-md border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900">
              Done. The vendors are saved — run the crawler to collect published
              email addresses, which costs nothing at Google.
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

/**
 * What a finished search actually produced, town-trade by town-trade.
 *
 * The default view is "found nothing", because that is the question worth
 * asking of a completed run — a town where every trade came back empty is
 * usually a coverage mistake, not a market with no contractors.
 */
function JobBreakdown({ jobId, isAdmin, onDeepened }: {
  jobId: string; isAdmin: boolean; onDeepened: () => void;
}) {
  const [outcome, setOutcome] = useState<'any' | 'productive' | 'empty'>('any');
  const [data, setData] = useState<Paged<JobDetailRow> | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [deepening, setDeepening] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    void api<Paged<JobDetailRow>>(`/api/jobs/${jobId}/detail?outcome=${outcome}&limit=200`)
      .then((d) => { if (!cancelled) setData(d); })
      .catch((err) => { if (!cancelled) setError(err); });
    return () => { cancelled = true; };
  }, [jobId, outcome]);

  async function deepen() {
    setDeepening(true); setError(null);
    try {
      await api(`/api/jobs/${jobId}/deepen`, { method: 'POST', body: { templates: 7 } });
      onDeepened();
    } catch (err) { setError(err); }
    finally { setDeepening(false); }
  }

  const TABS = [
    { id: 'any', label: 'All' },
    { id: 'productive', label: 'Found vendors' },
    { id: 'empty', label: 'Found nothing' },
  ] as const;

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-1">
          {TABS.map((t) => (
            <button key={t.id} onClick={() => setOutcome(t.id)}
              className={`rounded px-2.5 py-1 text-xs font-medium transition ${
                outcome === t.id ? 'bg-ink-100 text-ink-900'
                                 : 'text-ink-600 hover:bg-ink-50'}`}>
              {t.label}
            </button>
          ))}
        </div>
        {isAdmin && (
          <Button variant="secondary" onClick={deepen} disabled={deepening}>
            {deepening ? <Spinner label="Starting…" /> : 'Search these towns again, deeper'}
          </Button>
        )}
      </div>

      {error != null && <div className="mb-2"><ErrorBox error={error} /></div>}

      {!data ? <Spinner label="Loading…" />
        : data.rows.length === 0 ? (
          <Empty>
            {outcome === 'empty' ? 'Every town-trade found something.' : 'Nothing recorded.'}
          </Empty>
        ) : (
          <>
            <div className="max-h-80 overflow-y-auto rounded-md border border-ink-100">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 bg-white text-xs uppercase tracking-wide text-ink-400">
                  <tr>
                    <th className="px-3 py-1.5">Town</th><th>Trade</th>
                    <th className="text-right">Kept</th>
                    <th className="text-right">Seen</th>
                    <th className="px-3 text-right">Queries</th>
                  </tr>
                </thead>
                <tbody className="nums">
                  {data.rows.map((r) => (
                    <tr key={r.job_town_trade_id} className="border-t border-ink-100">
                      <td className="px-3 py-1.5">
                        <span className="font-medium">{r.city}</span>
                        <span className="ml-1.5 text-ink-400">{r.state_code}</span>
                      </td>
                      <td className="text-ink-600">{r.trade}</td>
                      <td className="text-right">
                        {r.qualified > 0
                          ? <span className="font-medium text-emerald-700">{r.qualified}</span>
                          : <span className="text-ink-400">0</span>}
                      </td>
                      <td className="text-right text-ink-600">{fmt(r.places_returned)}</td>
                      <td className="px-3 text-right text-ink-400">{fmt(r.queries_spent)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-1.5 text-xs text-ink-400">
              Showing {fmt(data.rows.length)} of {fmt(data.total)}.
              {outcome === 'empty' && data.total > 0 && (
                <> A town-trade that saw results but kept none was filtered by your
                   rating and review thresholds — lower them in Settings to
                   recover those without re-searching.</>
              )}
            </p>
          </>
        )}
    </div>
  );
}

function Mini({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-md border border-ink-200 px-3 py-2">
      <p className="text-xs uppercase tracking-wide text-ink-400">{label}</p>
      <p className="nums mt-0.5 text-lg font-semibold">{value}</p>
      {sub && <p className="nums text-xs text-ink-600">{sub}</p>}
    </div>
  );
}


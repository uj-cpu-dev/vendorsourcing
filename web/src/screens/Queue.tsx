import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';

/**
 * The harvest queue, and what it found.
 *
 * Deliberately self-contained. Nothing here reads or writes contractors:
 * Google Places fills that list, reading websites fills this one, and the
 * two stay apart so the cost of the paid one stays visible.
 *
 * THE FILE IS PARSED HERE, NOT ON THE SERVER.
 *
 * Germany's file is about 30MB. Posting that in one request would mean the
 * API holding it as a string on a 2GB box. Parsing in the browser and posting
 * in batches means the server never holds more than a few thousand rows, a
 * failed chunk costs one chunk, and the progress bar is real rather than
 * decorative.
 */

const BATCH = 2_000;
const PAGE = 50;

interface Status {
  waiting: number; ready: number; crawling: number;
  done: number; failed: number; found: number; total: number;
  last_country: string | null; last_upload: string | null;
}

interface Row {
  id: string; osm_id: string;
  name: string | null; website: string; host: string;
  city: string | null; country: string | null;
  found_email: string | null; emails: string[] | null;
  confidence: string | null; source_url: string | null;
  status: string; error: string | null; crawled_at: string | null;
}

type Only = 'found' | 'empty' | 'failed';

/** CSV with quoted fields. The name column contains commas often enough
 *  that splitting on comma alone silently corrupts about 1 row in 50. */
function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }

  const head = rows.shift();
  if (!head) return [];
  return rows
    .filter((r) => r.length >= head.length && r.some(Boolean))
    .map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), r[i] ?? ''])));
}

/** Quoting on the way out, for the same reason as above. */
function toCsv(rows: Row[]): string {
  const cell = (v: unknown) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const head = ['name', 'email', 'all_emails', 'website', 'host',
                'city', 'country', 'confidence', 'source_url', 'read_at'];
  const body = rows.map((r) => [
    r.name, r.found_email, (r.emails ?? []).join(' '), r.website, r.host,
    r.city, r.country, r.confidence, r.source_url,
    r.crawled_at?.slice(0, 19).replace('T', ' '),
  ].map(cell).join(','));
  return [head.join(','), ...body].join('\n');
}

function Tile({ label, value, hint, tone = 'plain' }: {
  label: string; value: number; hint?: string;
  tone?: 'plain' | 'good' | 'busy';
}) {
  const ring = tone === 'good' ? 'border-brand-200 bg-brand-50'
             : tone === 'busy' ? 'border-amber-200 bg-amber-50'
             : 'border-ink-200 bg-white';
  return (
    <div className={`rounded-2xl border p-4 ${ring}`}>
      <p className="text-xs font-medium uppercase tracking-wide text-ink-500">{label}</p>
      <p className="nums mt-1 text-3xl font-semibold text-ink-900">
        {value.toLocaleString()}
      </p>
      {hint && <p className="mt-0.5 text-xs text-ink-500">{hint}</p>}
    </div>
  );
}

export default function Queue() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [size, setSize] = useState(1_000);
  const [confirmClear, setConfirmClear] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [only, setOnly] = useState<Only>('found');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(() => {
    void api<Status>('/api/osm/status').then(setStatus, () => {});
  }, []);

  const loadRows = useCallback(() => {
    const p = new URLSearchParams({
      only, limit: String(PAGE), offset: String(page * PAGE),
    });
    if (q.trim()) p.set('q', q.trim());
    void api<{ rows: Row[]; total: number }>(`/api/osm/results?${p}`)
      .then((r) => { setRows(r.rows); setTotal(r.total); }, () => {});
  }, [only, page, q]);

  // Poll while the worker is reading, idle otherwise. A dashboard that asks
  // every five seconds forever is what took the last one down.
  useEffect(() => {
    load();
    const working = (status?.ready ?? 0) + (status?.crawling ?? 0) > 0;
    const t = setInterval(load, working ? 5_000 : 30_000);
    return () => clearInterval(t);
  }, [load, status?.ready, status?.crawling]);

  // Debounced so typing in the search box does not fire a query per keystroke.
  useEffect(() => {
    const t = setTimeout(loadRows, q ? 300 : 0);
    return () => clearTimeout(t);
  }, [loadRows, q]);

  // New results arrive while the worker runs, so refresh the list too.
  useEffect(() => { loadRows(); }, [status?.done, status?.found, loadRows]);

  useEffect(() => { setPage(0); }, [only, q]);

  async function onFile(file: File) {
    setErr(null); setNote(null); setConfirmClear(false);
    let done = 0;
    try {
      const parsed = parseCsv(await file.text());
      if (parsed.length === 0) { setErr('No rows in that file.'); return; }

      const country = parsed[0]?.['country'] ?? file.name.split('-')[0] ?? null;
      let inserted = 0, updated = 0, skipped = 0;

      for (let i = 0; i < parsed.length; i += BATCH) {
        setBusy(`Uploading ${Math.min(i + BATCH, parsed.length).toLocaleString()}`
              + ` of ${parsed.length.toLocaleString()}…`);
        const chunk = parsed.slice(i, i + BATCH).map((r) => ({
          osm_id: r['osm_id'], name: r['name'], website: r['website'],
          city: r['city'], phone: r['phone'], country: r['country'],
        }));
        const out = await api<{ inserted: number; updated: number; skipped: number }>(
          '/api/osm/upload', { method: 'POST', body: { rows: chunk, country } });
        inserted += out.inserted; updated += out.updated; skipped += out.skipped;
        done = i + chunk.length;
      }

      setNote(`${inserted.toLocaleString()} new`
            + (updated ? `, ${updated.toLocaleString()} already here` : '')
            + (skipped ? `, ${skipped.toLocaleString()} unusable` : '')
            + '. Nothing is read until you press Run.');
      load();
    } catch (e) {
      // Say where it stopped. A bare message leaves you guessing whether
      // anything landed at all — and everything up to here did.
      setErr(`${(e as Error).message}`
           + (done ? `  (${done.toLocaleString()} rows had already been accepted; `
                   + 'uploading the same file again fills the rest)' : ''));
      load();
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function run() {
    setErr(null); setNote(null); setConfirmClear(false); setBusy('Releasing…');
    try {
      const out = await api<{ released: number }>(
        '/api/osm/run', { method: 'POST', body: { n: size } });
      setNote(out.released === 0
        ? 'Nothing waiting to release.'
        : `${out.released.toLocaleString()} released. The worker picks them up `
          + 'within a minute — the numbers below will start moving.');
      load();
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(null); }
  }

  /**
   * Stop, without losing anything.
   *
   * Released rows go back to waiting. Before this existed, the only way to
   * halt a run was Clear — which deletes, taking the rest of the queue with
   * it. Rows a dead worker left stuck in 'crawling' come back too.
   */
  async function stop() {
    setErr(null); setNote(null); setConfirmClear(false); setBusy('Stopping…');
    try {
      const out = await api<{ stopped: number }>(
        '/api/osm/stop', { method: 'POST', body: {} });
      setNote(out.stopped === 0
        ? 'Nothing was released.'
        : `${out.stopped.toLocaleString()} put back to waiting. `
          + 'Nothing was deleted — press Run whenever you want to carry on.');
      load();
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(null); }
  }

  /**
   * Remove everything not yet visited.
   *
   * Only waiting and released rows go. Anything already read is kept, on
   * purpose: those rows are the record of what has been visited, and
   * deleting them would mean a re-upload crawls the same sites over again.
   */
  async function clearQueue() {
    setErr(null); setNote(null); setBusy('Clearing…');
    try {
      const out = await api<{ deleted: number }>(
        '/api/osm/clear', { method: 'POST', body: {} });
      setNote(`${out.deleted.toLocaleString()} removed. `
            + 'Sites already read are kept, so they will not be visited twice.');
      setConfirmClear(false);
      load(); loadRows();
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(null); }
  }

  async function download() {
    setErr(null); setBusy('Building the file…');
    try {
      const p = new URLSearchParams({ only, limit: '20000', offset: '0' });
      if (q.trim()) p.set('q', q.trim());
      const all = await api<{ rows: Row[] }>(`/api/osm/results?${p}`);
      const blob = new Blob([toCsv(all.rows)], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `queue-${only}-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      if (all.rows.length === 20_000) {
        setNote('Capped at 20,000 rows. Narrow it with the search box for the rest.');
      }
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(null); }
  }

  function copy(address: string) {
    void navigator.clipboard.writeText(address).then(() => {
      setCopied(address);
      setTimeout(() => setCopied(null), 1200);
    }, () => {});
  }

  const waiting = status?.waiting ?? 0;
  const working = (status?.ready ?? 0) + (status?.crawling ?? 0);
  const unread = waiting + (status?.ready ?? 0);
  const options = useMemo(
    () => [100, 500, 1_000, 5_000, 10_000].filter((n) => n <= Math.max(waiting, 100)),
    [waiting]);
  const pages = Math.ceil(total / PAGE);

  return (
    <div className="space-y-5">

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Waiting"  value={waiting} hint="uploaded, not read yet" />
        <Tile label="Reading"  value={working} tone={working ? 'busy' : 'plain'}
              hint={working ? 'the worker is on these' : 'nothing running'} />
        <Tile label="Read"     value={status?.done ?? 0} hint="finished, either way" />
        <Tile label="Found"    value={status?.found ?? 0} tone="good"
              hint="with an address" />
      </div>

      {/* ── upload ─────────────────────────────────────────────── */}
      <section className="rounded-2xl border border-ink-200 bg-white p-5">
        <h2 className="text-sm font-semibold text-ink-900">Add sites to read</h2>
        <p className="mt-1 text-sm text-ink-600">
          Drop a <code className="rounded bg-ink-100 px-1">crawl-queue.csv</code> from a
          harvest. Uploading only stages them — nothing is visited until you press Run.
        </p>

        <label className="mt-3 flex cursor-pointer items-center justify-center rounded-xl
                          border-2 border-dashed border-ink-300 px-4 py-7
                          text-sm text-ink-600 hover:border-brand-400 hover:bg-brand-50"
               onDragOver={(e) => e.preventDefault()}
               onDrop={(e) => {
                 e.preventDefault();
                 const f = e.dataTransfer.files?.[0];
                 if (f) void onFile(f);
               }}>
          <input ref={fileRef} type="file" accept=".csv,text/csv" className="sr-only"
                 onChange={(e) => { const f = e.target.files?.[0]; if (f) void onFile(f); }} />
          {busy ?? 'Choose a file, or drag one here'}
        </label>

        <div className="mt-3 flex flex-wrap items-center gap-3">
          {status?.last_country && (
            <p className="mr-auto text-xs text-ink-500">
              Last upload: {status.last_country}
              {status.last_upload && ` · ${status.last_upload.slice(0, 10)}`}
            </p>
          )}

          {/* Wrong file? This is the way back. Two steps, because it is the
              only destructive control on the page. */}
          {unread > 0 && !confirmClear && (
            <button onClick={() => setConfirmClear(true)} disabled={!!busy}
                    className="text-sm text-ink-500 underline-offset-2
                               hover:text-red-700 hover:underline disabled:opacity-40">
              Remove the {unread.toLocaleString()} not yet read
            </button>
          )}

          {confirmClear && (
            <div className="flex flex-wrap items-center gap-3 rounded-xl border
                            border-red-200 bg-red-50 px-3 py-2">
              <span className="text-sm text-red-900">
                Remove {unread.toLocaleString()} unread? Sites already read stay,
                so they will not be visited twice.
              </span>
              <button onClick={() => void clearQueue()} disabled={!!busy}
                      className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium
                                 text-white hover:bg-red-700 disabled:opacity-40">
                Remove them
              </button>
              <button onClick={() => setConfirmClear(false)}
                      className="text-sm text-ink-600 hover:text-ink-900">
                Keep them
              </button>
            </div>
          )}
        </div>
      </section>

      {/* ── run ────────────────────────────────────────────────── */}
      <section className="rounded-2xl border border-ink-200 bg-white p-5">
        <h2 className="text-sm font-semibold text-ink-900">Read some</h2>
        <p className="mt-1 text-sm text-ink-600">
          Costs nothing — these are websites, not searches. Stop whenever by
          simply not releasing more.
        </p>

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <select value={size} onChange={(e) => setSize(Number(e.target.value))}
                  disabled={waiting === 0}
                  className="rounded-xl border border-ink-300 px-3 py-2 text-sm">
            {options.map((n) => (
              <option key={n} value={n}>{n.toLocaleString()} sites</option>
            ))}
            {waiting > 0 && waiting < 100 && (
              <option value={waiting}>all {waiting.toLocaleString()}</option>
            )}
          </select>

          <button onClick={() => void run()} disabled={waiting === 0 || !!busy}
                  className="rounded-xl bg-brand-600 px-4 py-2 text-sm font-medium
                             text-white hover:bg-brand-700 disabled:opacity-40">
            Run
          </button>

          {/* Only here when there is something to stop. */}
          {working > 0 && (
            <button onClick={() => void stop()} disabled={!!busy}
                    className="rounded-xl border border-ink-300 px-4 py-2 text-sm
                               font-medium text-ink-700 hover:border-red-300
                               hover:bg-red-50 hover:text-red-800 disabled:opacity-40">
              Stop
            </button>
          )}

          {working > 0 && (
            <span className="text-sm text-ink-500">
              {working.toLocaleString()} out with the worker. Stop puts them back —
              nothing is deleted.
            </span>
          )}

          {waiting === 0 && working === 0 && (
            <span className="text-sm text-ink-500">Nothing waiting — upload a file first.</span>
          )}
        </div>
      </section>

      {note && (
        <p className="rounded-xl border border-brand-200 bg-brand-50 px-4 py-3
                      text-sm text-brand-900">{note}</p>
      )}
      {err && (
        <p className="rounded-xl border border-red-200 bg-red-50 px-4 py-3
                      text-sm text-red-800">{err}</p>
      )}

      {/* ── results ────────────────────────────────────────────── */}
      <section className="rounded-2xl border border-ink-200 bg-white">
        <div className="flex flex-wrap items-center gap-3 border-b border-ink-200 p-5">
          <div className="mr-auto">
            <h2 className="text-sm font-semibold text-ink-900">What the queue found</h2>
            <p className="mt-0.5 text-sm text-ink-600">
              {total.toLocaleString()} {only === 'found' ? 'with an address'
                : only === 'empty' ? 'read, nothing published' : 'that failed'}
              {' '}· separate from Contractors, which is the Google side
            </p>
          </div>

          <input value={q} onChange={(e) => setQ(e.target.value)}
                 placeholder="Search name, domain or address…"
                 className="w-56 rounded-xl border border-ink-300 px-3 py-2 text-sm" />

          <select value={only} onChange={(e) => setOnly(e.target.value as Only)}
                  className="rounded-xl border border-ink-300 px-3 py-2 text-sm">
            <option value="found">With an address</option>
            <option value="empty">Nothing published</option>
            <option value="failed">Failed</option>
          </select>

          <button onClick={() => void download()} disabled={total === 0 || !!busy}
                  className="rounded-xl bg-brand-600 px-4 py-2 text-sm font-medium
                             text-white hover:bg-brand-700 disabled:opacity-40">
            Download CSV ({total.toLocaleString()})
          </button>
        </div>

        {rows.length === 0 ? (
          <p className="p-8 text-center text-sm text-ink-500">
            {status?.done ? 'Nothing matches that.'
              : 'Nothing read yet. Upload a file and press Run.'}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ink-200 text-left text-xs
                               uppercase tracking-wide text-ink-500">
                  <th className="px-5 py-3 font-medium">Company</th>
                  <th className="px-5 py-3 font-medium">Address</th>
                  <th className="px-5 py-3 font-medium">Where</th>
                  <th className="px-5 py-3 font-medium">Read</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-b border-ink-100 last:border-0
                                            hover:bg-ink-50/50">
                    <td className="px-5 py-3 align-top">
                      <div className="font-medium text-ink-900">
                        {r.name || r.host}
                      </div>
                      <a href={r.website} target="_blank" rel="noreferrer"
                         className="text-xs text-ink-500 underline-offset-2 hover:underline">
                        {r.host}
                      </a>
                    </td>

                    <td className="px-5 py-3 align-top">
                      {r.found_email ? (
                        <>
                          <button onClick={() => copy(r.found_email!)}
                                  title="Copy"
                                  className="font-medium text-ink-900 hover:text-brand-700">
                            {r.found_email}
                          </button>
                          {copied === r.found_email && (
                            <span className="ml-2 text-xs text-brand-700">copied</span>
                          )}
                          <div className="mt-0.5 flex flex-wrap gap-2 text-xs text-ink-500">
                            {r.confidence && <span>{r.confidence}</span>}
                            {(r.emails?.length ?? 0) > 1 && (
                              <span>+{r.emails!.length - 1} more</span>
                            )}
                            {r.source_url && (
                              <a href={r.source_url} target="_blank" rel="noreferrer"
                                 className="underline-offset-2 hover:underline">page</a>
                            )}
                          </div>
                        </>
                      ) : (
                        <span className="text-ink-500">{r.error || '—'}</span>
                      )}
                    </td>

                    <td className="px-5 py-3 align-top text-ink-600">
                      {[r.city, r.country].filter(Boolean).join(', ') || '—'}
                    </td>

                    <td className="px-5 py-3 align-top text-xs text-ink-500">
                      {r.crawled_at?.slice(0, 10) ?? '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {pages > 1 && (
          <div className="flex items-center justify-between border-t border-ink-200 p-4">
            <button onClick={() => setPage((p) => Math.max(0, p - 1))}
                    disabled={page === 0}
                    className="rounded-lg border border-ink-300 px-3 py-1.5
                               text-sm disabled:opacity-40">
              Back
            </button>
            <span className="text-sm text-ink-500">
              {page + 1} of {pages.toLocaleString()}
            </span>
            <button onClick={() => setPage((p) => Math.min(pages - 1, p + 1))}
                    disabled={page >= pages - 1}
                    className="rounded-lg border border-ink-300 px-3 py-1.5
                               text-sm disabled:opacity-40">
              Next
            </button>
          </div>
        )}
      </section>

      {(status?.failed ?? 0) > 0 && (
        <p className="text-xs text-ink-500">
          {status!.failed.toLocaleString()} failed outright — usually a site that
          no longer resolves. They are left alone rather than retried forever.
        </p>
      )}
    </div>
  );
}

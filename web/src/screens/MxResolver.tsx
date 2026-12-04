import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';

/**
 * The MX resolver: which of a harvest list can actually receive mail.
 *
 * TWO TABS
 *
 *   Active    files in flight. Rows live in browser memory and go on a
 *             refresh, which is fine — this tab is only "work now".
 *   History   the durable record, from the server, with the finished
 *             list downloadable again months later.
 *
 * WHERE THE WORK HAPPENS
 *
 * The CSV is read, filtered and written back out in this browser. Only
 * the distinct domain names are posted while resolving — 3MB of text
 * for a 440,000-row file against 30MB for the file itself.
 *
 * THE SNAPSHOT IS THE EXCEPTION, AND IT IS DELIBERATE
 *
 * When you download a result, the same bytes also go to S3, so you can
 * fetch that exact list again from any machine without the original
 * file. That means the addresses do leave this machine. It is the whole
 * point of History and it is worth being plain about rather than
 * keeping a promise the app no longer makes.
 *
 * The upload goes browser -> S3 on a presigned URL. It never passes
 * through the API, so there is no body limit to raise and no reason for
 * the server to hold tens of megabytes in memory.
 *
 * WHAT COUNTS AS DELIVERABLE
 *
 *   mx      has an MX record
 *   a       no MX but an A record — RFC 5321 delivers there anyway
 *   dead    nothing, or a null MX
 *   absent  nobody asked yet, or DNS never answered
 *
 * Only mx and a go in the file. A domain that exhausts its retries
 * stays absent for good, which is why a run is never described as
 * "unfinished" — it would have said so forever. The count of those is
 * shown as its own column instead.
 */

const BATCH = 2_000;
const POLL_MS = 4_000;
const EMAIL = /^[^@\s]+@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

type Verdict = 'mx' | 'a' | 'dead';
type State = 'ready' | 'queueing' | 'working' | 'done';
type Tab = 'active' | 'history';

interface Row {
  id: string;
  name: string;
  header: string | null;
  column: string;
  lines: string[];
  emailOf: string[];
  domains: string[];
  unusable: number;
  state: State;
  queued: number;
  known: number;
  runId: string | null;
  saved: 'no' | 'saving' | 'yes';
  note: string;
}

interface Run {
  id: string;
  filename: string;
  startedAt: string;
  finishedAt: string | null;
  addresses: number;
  domains: number;
  newDomains: number;
  deliverable: number | null;
  dead: number | null;
  unresolved: number | null;
  bytes: number | null;
  hasFile: boolean;
}

/** Split one CSV line, respecting quotes. Harvest files quote names. */
function cells(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * Find the email column by looking at the data, not the header. A
 * scraped file often has no header worth trusting, and the column
 * holding the most things shaped like an address is the one.
 */
function parse(name: string, text: string):
    Omit<Row, 'id' | 'state' | 'queued' | 'known' | 'runId' | 'saved' | 'note'> | string {
  const all = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (all.length === 0) return 'that file is empty';

  const first = cells(all[0]!);
  const headerLooksLikeOne = !first.some((c) => EMAIL.test(c.trim().toLowerCase()));
  const header = headerLooksLikeOne ? all[0]! : null;
  const body = headerLooksLikeOne ? all.slice(1) : all;
  if (body.length === 0) return 'that file has a header and nothing else';

  const sample = body.slice(0, 500).map(cells);
  const width = Math.max(...sample.map((r) => r.length));
  let col = -1;
  let best = 0;
  for (let i = 0; i < width; i++) {
    const hits = sample.filter((r) => EMAIL.test((r[i] ?? '').trim().toLowerCase())).length;
    if (hits > best) { best = hits; col = i; }
  }
  if (col < 0) return 'no column in that file holds email addresses';

  const lines: string[] = [];
  const emailOf: string[] = [];
  const seen = new Set<string>();
  const domains = new Set<string>();
  let unusable = 0;
  for (const line of body) {
    const v = (cells(line)[col] ?? '').trim().toLowerCase();
    if (!v || !EMAIL.test(v)) { unusable++; continue; }
    if (seen.has(v)) continue;
    seen.add(v);
    lines.push(line);
    emailOf.push(v);
    domains.add(v.slice(v.indexOf('@') + 1));
  }
  if (lines.length === 0) return 'no usable addresses in that file';

  const columnName = header ? (cells(header)[col] ?? `column ${col + 1}`) : `column ${col + 1}`;
  return { name, header, column: columnName, lines, emailOf,
           domains: [...domains].sort(), unusable };
}

function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

const n = (x: number) => x.toLocaleString();

function size(bytes: number | null): string {
  if (bytes === null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** "4 Dec, 09:53" in the reader's own timezone. */
function when(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  });
}

/**
 * The run id is made here, not by the database. A bigserial column needs
 * a sequence, a sequence needs a grant of its own, and that grant was
 * missing — every insert failed while the select beside it returned
 * nothing. Generating it here removes the sequence entirely.
 */
function newRunId(): string {
  try {
    const c = globalThis.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  } catch { /* fall through */ }
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function saveLocally(body: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([body], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ════════════════════════════════════════════════════════════════════

export default function MxResolver() {
  const [tab, setTab] = useState<Tab>('active');
  const [historyAt, setHistoryAt] = useState(0);

  return (
    // No heading: AppShell renders the title and subtitle from App.tsx.
    <div className="space-y-5">
      <div className="flex gap-6 border-b border-slate-200">
        {(['active', 'history'] as Tab[]).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={`-mb-px pb-2.5 text-sm font-medium border-b-2 transition-colors ${
              tab === t
                ? 'border-slate-900 text-slate-900'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            {t === 'active' ? 'Active' : 'History'}
          </button>
        ))}
      </div>

      {/* Both stay mounted: switching tabs mid-resolve must not throw
          away the rows or stop the polling. */}
      <div className={tab === 'active' ? '' : 'hidden'}>
        <Active onSaved={() => setHistoryAt((x) => x + 1)} />
      </div>
      <div className={tab === 'history' ? '' : 'hidden'}>
        <History reloadAt={historyAt} />
      </div>
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════

function Active({ onSaved }: { onSaved: () => void }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [verdicts, setVerdicts] = useState<Map<string, Verdict>>(new Map());
  const [pending, setPending] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const [reading, setReading] = useState(false);

  // The poll runs on a timer and cannot close over state; these are what
  // it reads instead.
  const rowsRef = useRef<Row[]>([]);
  const verdictsRef = useRef<Map<string, Verdict>>(new Map());
  useEffect(() => { rowsRef.current = rows; }, [rows]);
  useEffect(() => { verdictsRef.current = verdicts; }, [verdicts]);

  const settle = useCallback(() => {
    setRows((rs) => rs.map((r) => {
      if (r.state !== 'working') return r;
      const left = r.domains.some((d) => !verdictsRef.current.has(d));
      return left ? r : { ...r, state: 'done' };
    }));
  }, []);

  const tick = useCallback(async () => {
    try {
      const s = await api<{ pending: number }>('/api/mx/status');
      setPending(s.pending);
    } catch { /* a missed poll is not worth shouting about */ }

    const want = new Set<string>();
    for (const r of rowsRef.current) {
      if (r.state !== 'working') continue;
      for (const d of r.domains) if (!verdictsRef.current.has(d)) want.add(d);
    }
    if (want.size === 0) { settle(); return; }

    try {
      const found = new Map(verdictsRef.current);
      for (const part of chunk([...want], BATCH)) {
        const res = await api<{ verdicts: Record<string, Verdict | null> }>(
          '/api/mx/verdicts', { method: 'POST', body: { domains: part } });
        for (const [d, v] of Object.entries(res.verdicts)) if (v !== null) found.set(d, v);
      }
      verdictsRef.current = found;
      setVerdicts(found);
      settle();
    } catch {
      setNote('could not read the answers back just now — still trying');
    }
  }, [settle]);

  const active = rows.some((r) => r.state === 'working');
  useEffect(() => {
    if (!active) return;
    const h = window.setInterval(() => { void tick(); }, POLL_MS);
    return () => window.clearInterval(h);
  }, [active, tick]);

  /**
   * Read and count the picked files, and ask which of their domains
   * already have answers. That lookup is a read; it queues nothing.
   */
  const onPick = useCallback(async (picked: File[]) => {
    setReading(true);
    setNote('');
    const bad: string[] = [];
    for (const f of picked) {
      const parsed = parse(f.name, await f.text());
      if (typeof parsed === 'string') { bad.push(`${f.name}: ${parsed}`); continue; }

      let known = 0;
      try {
        const found = new Map(verdictsRef.current);
        for (const part of chunk(parsed.domains, BATCH)) {
          const res = await api<{ verdicts: Record<string, Verdict | null> }>(
            '/api/mx/verdicts', { method: 'POST', body: { domains: part } });
          for (const [d, v] of Object.entries(res.verdicts)) if (v !== null) found.set(d, v);
        }
        verdictsRef.current = found;
        setVerdicts(found);
        for (const d of parsed.domains) if (found.has(d)) known++;
      } catch {
        bad.push(`${f.name}: could not check what is already known — Start still works`);
      }

      setRows((rs) => [...rs, {
        ...parsed,
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        state: 'ready', queued: 0, known, runId: null, saved: 'no', note: '',
      }]);
    }
    if (bad.length) setNote(bad.join(' · '));
    setReading(false);
  }, []);

  /** Queue only what we do not know, and open a row in the history. */
  const start = useCallback(async (id: string) => {
    const row = rowsRef.current.find((r) => r.id === id);
    if (!row || row.state !== 'ready') return;
    const patch = (f: (r: Row) => Row) =>
      setRows((rs) => rs.map((r) => (r.id === id ? f(r) : r)));

    const todo = row.domains.filter((d) => !verdictsRef.current.has(d));
    patch((r) => ({ ...r, state: 'queueing', queued: 0, note: '' }));

    const mine = newRunId();
    let runId: string | null = null;
    try {
      await api('/api/mx/runs', {
        method: 'POST',
        body: {
          id: mine,
          filename: row.name,
          addresses: row.lines.length,
          domains: row.domains.length,
          newDomains: todo.length,
        },
      });
      runId = mine;
      onSaved();
    } catch { /* history is a nicety; never block the work for it */ }
    patch((r) => ({ ...r, runId }));

    const batches = chunk(todo, BATCH);
    for (let i = 0; i < batches.length; i++) {
      try {
        await api('/api/mx/domains', { method: 'POST', body: { domains: batches[i] } });
      } catch {
        patch((r) => ({ ...r,
          note: `batch ${i + 1} of ${batches.length} did not go through` }));
      }
      patch((r) => ({ ...r, queued: r.queued + (batches[i]?.length ?? 0) }));
    }
    patch((r) => ({ ...r, state: 'working' }));
    void tick();
  }, [tick, onSaved]);

  const remove = useCallback((id: string) => {
    setRows((rs) => rs.filter((r) => r.id !== id));
  }, []);

  const stats = useMemo(() => {
    const m = new Map<string, { good: number; dead: number; unknown: number; answered: number }>();
    for (const r of rows) {
      let good = 0; let dead = 0; let unknown = 0;
      for (const e of r.emailOf) {
        const v = verdicts.get(e.slice(e.indexOf('@') + 1));
        if (v === 'mx' || v === 'a') good++;
        else if (v === 'dead') dead++;
        else unknown++;
      }
      let answered = 0;
      for (const d of r.domains) if (verdicts.has(d)) answered++;
      m.set(r.id, { good, dead, unknown, answered });
    }
    return m;
  }, [rows, verdicts]);

  /** The surviving rows and the tallies, built once and shared. */
  const build = useCallback((r: Row) => {
    const keep: string[] = [];
    let good = 0; let dead = 0; let unknown = 0;
    for (let i = 0; i < r.lines.length; i++) {
      const v = verdictsRef.current.get(r.emailOf[i]!.slice(r.emailOf[i]!.indexOf('@') + 1));
      if (v === 'mx' || v === 'a') { keep.push(r.lines[i]!); good++; }
      else if (v === 'dead') dead++;
      else unknown++;
    }
    const body = (r.header ? [r.header, ...keep] : keep).join('\n') + '\n';
    const outName = r.name.replace(/\.csv$/i, '') + '-deliverable.csv';
    return { body, outName, good, dead, unknown };
  }, []);

  /** Record the tallies against the run. Quiet: it is bookkeeping. */
  const postTotals = useCallback(async (
    runId: string, t: { good: number; dead: number; unknown: number },
  ) => {
    try {
      await api(`/api/mx/runs/${runId}`, {
        method: 'POST',
        body: { deliverable: t.good, dead: t.dead, unresolved: t.unknown },
      });
      onSaved();
    } catch { /* bookkeeping */ }
  }, [onSaved]);

  /** Just the file, on this machine. Nothing leaves. */
  const downloadHere = useCallback((id: string) => {
    const r = rowsRef.current.find((x) => x.id === id);
    if (!r) return;
    const t = build(r);
    saveLocally(t.body, t.outName);
    if (r.runId) void postTotals(r.runId, t);
  }, [build, postTotals]);

  /**
   * Put the list in S3 so History can hand it back later.
   *
   * Its own button on purpose: this is the step where addresses leave
   * the machine, and it should be chosen rather than happening as a
   * side effect of asking for a download.
   *
   * Three steps, each with a failure worth naming: sign a URL, PUT to
   * S3, then have the server look in the bucket and confirm the object
   * is there. Only the third marks the row saved — a 200 from a PUT is
   * not the same thing as a file existing.
   */
  const saveToHistory = useCallback(async (id: string) => {
    const r = rowsRef.current.find((x) => x.id === id);
    if (!r || r.runId === null || r.saved === 'saving') return;
    const runId = r.runId;
    const patch = (f: (x: Row) => Row) =>
      setRows((rs) => rs.map((x) => (x.id === id ? f(x) : x)));

    patch((x) => ({ ...x, saved: 'saving', note: '' }));
    const t = build(r);
    await postTotals(runId, t);

    let signed: { url: string | null; key: string };
    try {
      signed = await api<{ url: string | null; key: string }>(
        `/api/mx/runs/${runId}/snapshot-url`, { method: 'POST' });
    } catch {
      patch((x) => ({ ...x, saved: 'no',
        note: 'The server could not sign an upload link. That usually means the '
            + 'API has no AWS credentials — in a container on EC2, check the '
            + 'instance metadata hop limit is 2.' }));
      return;
    }
    if (!signed.url) {
      patch((x) => ({ ...x, saved: 'no',
        note: 'Snapshot storage is switched off on the server.' }));
      return;
    }

    const blob = new Blob([t.body], { type: 'text/csv' });
    let res: Response;
    try {
      res = await fetch(signed.url, {
        method: 'PUT', body: blob, headers: { 'Content-Type': 'text/csv' },
      });
    } catch {
      // A cross-origin PUT that never gets a reply is a CORS rejection
      // far more often than it is a dead network.
      patch((x) => ({ ...x, saved: 'no',
        note: "The browser could not reach S3 at all. That is almost always the "
            + "bucket's CORS rule — it has to allow PUT from this site." }));
      return;
    }
    if (!res.ok) {
      patch((x) => ({ ...x, saved: 'no',
        note: res.status === 403
          ? 'S3 refused the upload (403). The signature or the region does not match.'
          : `S3 refused the upload (${res.status}).` }));
      return;
    }

    try {
      await api(`/api/mx/runs/${runId}/snapshot`, {
        method: 'POST', body: { key: signed.key } });
      patch((x) => ({ ...x, saved: 'yes', note: '' }));
      onSaved();
    } catch {
      patch((x) => ({ ...x, saved: 'no',
        note: 'The upload reported success but the file is not in the bucket, so '
            + 'nothing was recorded. Worth trying again.' }));
    }
  }, [build, postTotals, onSaved]);

  const readyCount = rows.filter((r) => r.state === 'ready').length;

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-slate-200 p-5">
        <div className="flex flex-wrap items-center gap-3">
          <label className="text-sm font-medium">Add CSVs</label>
          <input
            type="file"
            multiple
            accept=".csv,text/csv,text/plain"
            disabled={reading}
            onChange={(e) => {
              const fs = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (fs.length) void onPick(fs);
            }}
            className="block text-sm"
          />
          {readyCount > 1 && (
            <button
              type="button"
              onClick={() => {
                for (const r of rowsRef.current) if (r.state === 'ready') void start(r.id);
              }}
              className="rounded-lg border border-slate-300 text-sm font-medium px-3 py-1.5"
            >
              Start all {readyCount}
            </button>
          )}
        </div>
        <p className="text-xs text-slate-500 mt-2">
          Picking a file only reads and counts it. Nothing is looked up until you press Start.
        </p>
        {note && <p className="text-sm text-amber-700 mt-3">{note}</p>}
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-slate-500">
          No files in flight. Finished runs are under History.
        </p>
      ) : (
        <div className="rounded-xl border border-slate-200 overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-xs text-slate-500 border-b border-slate-200">
              <tr>
                <th className="text-left font-medium px-4 py-3">File</th>
                <th className="text-right font-medium px-4 py-3">Addresses</th>
                <th className="text-right font-medium px-4 py-3">Domains</th>
                <th className="text-left font-medium px-4 py-3 w-56">Progress</th>
                <th className="text-right font-medium px-4 py-3">Dead</th>
                <th className="text-right font-medium px-4 py-3">Deliverable</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const s = stats.get(r.id) ?? { good: 0, dead: 0, unknown: 0, answered: 0 };
                const done = r.state === 'queueing' ? r.known + r.queued : s.answered;
                const total = r.domains.length;
                return (
                  <tr key={r.id} className="border-b border-slate-100 last:border-0 align-top">
                    <td className="px-4 py-3">
                      <div className="font-medium break-all">{r.name}</div>
                      <div className="text-xs text-slate-500">
                        column <code className="px-1 bg-slate-100 rounded">{r.column}</code>
                        {r.unusable > 0 && <> · {n(r.unusable)} unusable</>}
                      </div>
                      {r.state === 'ready' && (
                        <div className="text-xs text-slate-500 mt-1">
                          {r.known === 0
                            ? <>all {n(total)} domains are new</>
                            : r.known === total
                              ? <span className="text-emerald-700">
                                  already answered — Start just builds the file
                                </span>
                              : <>{n(r.known)} already answered · <strong>{n(total - r.known)} new</strong></>}
                        </div>
                      )}
                      {r.note && <div className="text-xs text-amber-700 mt-1">{r.note}</div>}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{n(r.lines.length)}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{n(total)}</td>
                    <td className="px-4 py-3"><Progress row={r} done={done} total={total} /></td>
                    <td className="px-4 py-3 text-right tabular-nums text-slate-500">
                      {r.state === 'ready' ? '—' : n(s.dead)}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums font-medium">
                      {r.state === 'ready' ? '—' : n(s.good)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-2">
                        {r.state === 'ready' ? (
                          <button
                            type="button"
                            onClick={() => void start(r.id)}
                            className="rounded-lg bg-slate-900 text-white text-sm font-medium px-4 py-2"
                          >
                            Start
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => downloadHere(r.id)}
                              disabled={s.good === 0}
                              className="rounded-lg border border-slate-300 text-sm font-medium px-3 py-2 disabled:opacity-40"
                            >
                              Download
                            </button>
                            {r.saved === 'yes' ? (
                              <span className="text-sm text-emerald-700 font-medium px-2 whitespace-nowrap">
                                Saved ✓
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void saveToHistory(r.id)}
                                disabled={s.good === 0 || r.saved === 'saving' || r.runId === null}
                                className="rounded-lg bg-slate-900 text-white text-sm font-medium px-3 py-2 disabled:opacity-40 whitespace-nowrap"
                              >
                                {r.saved === 'saving' ? 'Saving…' : 'Save to History'}
                              </button>
                            )}
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => remove(r.id)}
                          title="Remove from this list. The lookups carry on regardless."
                          className="text-slate-400 hover:text-slate-700 px-1"
                        >
                          ×
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {rows.length > 0 && (
        <p className="text-xs text-slate-500">
          {pending !== null && <>{n(pending)} domains waiting across everything ever queued. </>}
          Download keeps the file here and nothing leaves. Save to History also puts a
          copy in S3 so you can fetch that exact list again from anywhere — that step
          is the one where addresses leave this machine. Domains with no answer are
          left out rather than guessed at.
        </p>
      )}
    </div>
  );
}

function Progress({ row, done, total }: { row: Row; done: number; total: number }) {
  const pct = total === 0 ? 0 : Math.round((done / total) * 100);
  const label =
    row.state === 'ready'    ? 'not started'
  : row.state === 'queueing' ? `queueing ${n(row.queued)} new`
  : row.state === 'done'     ? 'every domain has an answer'
  :                            `${n(done)} of ${n(total)} resolved`;
  return (
    <div>
      <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
        <div
          className={`h-full transition-all duration-500 ${
            row.state === 'done' ? 'bg-emerald-500' : 'bg-slate-900'}`}
          style={{ width: `${row.state === 'ready' ? 0 : pct}%` }}
        />
      </div>
      <div className={`text-xs mt-1 ${
        row.state === 'done' ? 'text-emerald-700' : 'text-slate-500'}`}>
        {label}{row.state !== 'ready' && row.state !== 'done' && ` · ${pct}%`}
      </div>
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════

function History({ reloadAt }: { reloadAt: number }) {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [snapshots, setSnapshots] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState('');

  useEffect(() => {
    let live = true;
    api<{ runs: Run[]; snapshots: boolean }>('/api/mx/runs')
      .then((r) => {
        if (!live) return;
        setRuns(r.runs);
        setSnapshots(r.snapshots);
        setFailed(false);
      })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [reloadAt]);

  /** Follow a presigned GET. The bytes come from S3, not from the API. */
  const fetchAgain = useCallback(async (run: Run) => {
    setBusy(run.id);
    setNote('');
    try {
      const r = await api<{ url: string }>(`/api/mx/runs/${run.id}/download`);
      window.location.href = r.url;
    } catch {
      setNote(`Could not fetch ${run.filename}. The file may have been removed `
            + `from the bucket.`);
    }
    setBusy(null);
  }, []);

  /**
   * Remove the file and the row. The server deletes the object first
   * and only drops the row if that worked, so a failure here leaves
   * everything as it was rather than orphaning a file in the bucket.
   */
  const forget = useCallback(async (run: Run) => {
    const what = run.hasFile
      ? `Delete ${run.filename} from ${when(run.startedAt)}? The file is removed `
        + `from S3 and the row goes with it. This cannot be undone.`
      : `Remove the record of ${run.filename} from ${when(run.startedAt)}? `
        + `There is no file attached to it.`;
    if (!window.confirm(what)) return;
    setBusy(run.id);
    setNote('');
    try {
      await api(`/api/mx/runs/${run.id}`, { method: 'DELETE' });
      setRuns((rs) => (rs ?? []).filter((x) => x.id !== run.id));
    } catch {
      setNote(`Could not delete ${run.filename}. Nothing was removed — the file `
            + `and the row are both still there.`);
    }
    setBusy(null);
  }, []);

  if (failed) return <p className="text-sm text-slate-500">Could not load the history.</p>;
  if (runs === null) return <p className="text-sm text-slate-500">Loading…</p>;
  if (runs.length === 0) {
    return <p className="text-sm text-slate-500">
      Nothing yet. Files you start in Active show up here.
    </p>;
  }

  return (
    <div className="space-y-3">
      {!snapshots && (
        <p className="text-sm text-amber-700">
          Snapshot storage is not reachable, so these runs are a record only —
          there is no file to fetch back. Check the bucket policy and CORS.
        </p>
      )}
      {note && <p className="text-sm text-amber-700">{note}</p>}

      <div className="rounded-xl border border-slate-200 overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-slate-500 border-b border-slate-200">
            <tr>
              <th className="text-left  font-medium px-4 py-2.5">When</th>
              <th className="text-left  font-medium px-4 py-2.5">File</th>
              <th className="text-right font-medium px-4 py-2.5">Addresses</th>
              <th className="text-right font-medium px-4 py-2.5">Domains</th>
              <th className="text-right font-medium px-4 py-2.5">Resolved here</th>
              <th className="text-right font-medium px-4 py-2.5">Deliverable</th>
              <th className="text-right font-medium px-4 py-2.5">Dead</th>
              <th className="text-right font-medium px-4 py-2.5">No answer</th>
              <th className="text-right font-medium px-4 py-2.5">File</th>
              <th className="px-4 py-2.5" />
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id} className="border-b border-slate-100 last:border-0">
                <td className="px-4 py-2.5 whitespace-nowrap text-slate-500">{when(r.startedAt)}</td>
                <td className="px-4 py-2.5 break-all">{r.filename}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{n(r.addresses)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">{n(r.domains)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">{n(r.newDomains)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums font-medium">
                  {r.deliverable === null ? '—' : n(r.deliverable)}
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">
                  {r.dead === null ? '—' : n(r.dead)}
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">
                  {r.unresolved === null ? '—' : n(r.unresolved)}
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums text-slate-500 whitespace-nowrap">
                  {r.hasFile ? size(r.bytes) : <span className="text-slate-400">none</span>}
                </td>
                <td className="px-4 py-2.5">
                  <div className="flex items-center justify-end gap-2">
                    {r.hasFile && (
                      <button
                        type="button"
                        onClick={() => void fetchAgain(r)}
                        disabled={busy === r.id}
                        className="rounded-lg border border-slate-300 text-sm font-medium px-3 py-1.5 disabled:opacity-40 whitespace-nowrap"
                      >
                        {busy === r.id ? 'Fetching…' : 'Download'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void forget(r)}
                      disabled={busy === r.id}
                      title={r.hasFile
                        ? 'Delete the file from S3 and remove this row'
                        : 'Remove this row'}
                      className="rounded-lg border border-slate-300 text-sm font-medium px-3 py-1.5 text-rose-700 hover:bg-rose-50 disabled:opacity-40"
                    >
                      Delete
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="text-xs text-slate-500">
        A run gets a file when you press Save to History in Active. A row only says
        it has one after the server has looked in the bucket and found it. "No answer"
        is domains whose DNS never replied — left out of the file rather than guessed
        at, and they do not come back on their own.
      </p>
    </div>
  );
}

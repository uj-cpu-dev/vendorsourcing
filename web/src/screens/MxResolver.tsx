import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';

/**
 * The MX resolver. Give it harvest CSVs, get back the addresses that can
 * actually receive mail.
 *
 * THE FILES NEVER LEAVE THIS MACHINE.
 *
 * Only the distinct domain names are posted — about 3MB of text for a
 * 440,000-row file, against 30MB for the file itself. The addresses are
 * read here, filtered here, and written back out here. The server only
 * ever learns that someone wanted to know about example.com, which is a
 * public fact anyway.
 *
 * NOTHING STARTS ON ITS OWN
 *
 * Picking a file reads and counts it, and stops. Queueing 400,000 domains
 * because someone clicked the wrong row in a file dialog is not a thing
 * that should be possible, so Start is a button.
 *
 * SEVERAL FILES AT ONCE
 *
 * Each file is its own row with its own progress and its own download.
 * They share one answer table, so a domain that appears in two files is
 * looked up once and both rows get it. One poll covers all of them.
 *
 * WHAT YOU ALREADY KNOW IS FREE
 *
 * Picking a file asks which of its domains already have answers. That is
 * a read; it queues nothing. A list that overlaps last month's is mostly
 * answered before you press anything, and Start only queues the rest, so
 * the second run of a country costs a fraction of the first.
 *
 * THE HISTORY
 *
 * Starting a file opens a row in mx_run; finishing it fills in the
 * totals. That table is only the note of what was fed in and when — the
 * answers live in mx_domain and outlive it.
 *
 * WHY THERE IS NO JOB TO TRACK
 *
 * Domains are queued, the worker drains the queue, and the answers live in
 * mx_domain forever. Close this tab halfway through and nothing is lost:
 * the worker keeps going, and opening the same file tomorrow finds every
 * answer already there and builds the clean file at once.
 *
 * WHICH ADDRESSES SURVIVE
 *
 *   mx      has an MX record
 *   a       no MX, but an A record — RFC 5321 delivers there anyway
 *   dead    nothing at all, or a null MX
 *   absent  nobody has asked yet, or DNS did not answer
 *
 * Only 'mx' and 'a' go into the clean file. A domain with no answer is
 * left out rather than guessed at — that is the whole reason this tab
 * exists instead of reusing the crawler's lookup, which calls a timeout a
 * dead domain and remembers it.
 */

const BATCH = 2_000;
const POLL_MS = 4_000;
const EMAIL = /^[^@\s]+@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

type Verdict = 'mx' | 'a' | 'dead';
type State = 'ready' | 'queueing' | 'working' | 'done';

interface Row {
  id: string;
  name: string;
  header: string | null;
  column: string;
  lines: string[];          // the original rows, in order
  emailOf: string[];        // the address on each row, lowercased
  domains: string[];        // distinct, sorted
  unusable: number;
  state: State;
  queued: number;           // domains pushed so far, during 'queueing'
  known: number;            // already answered when the file was picked
  runId: string | null;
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
 * Find the email column by looking at the data, not the header. A scraped
 * file often has no header worth trusting, and the column that holds the
 * most things shaped like an address is the one that holds addresses.
 */
function parse(name: string, text: string):
    Omit<Row, 'id' | 'state' | 'queued' | 'known' | 'runId' | 'note'> | string {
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
    if (seen.has(v)) continue;          // one email, one row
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

/**
 * The run's id is made here, not by the database. A bigserial column
 * needs a sequence, a sequence needs a grant of its own, and that grant
 * was missing — every insert failed while the select beside it quietly
 * returned nothing. Generating it here removes the sequence entirely.
 * randomUUID needs a secure context, so there is a plain fallback.
 */
function newRunId(): string {
  try {
    const c = globalThis.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  } catch { /* fall through */ }
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export default function MxResolver() {
  const [rows, setRows] = useState<Row[]>([]);
  const [verdicts, setVerdicts] = useState<Map<string, Verdict>>(new Map());
  const [pending, setPending] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const [reading, setReading] = useState(false);

  // The poll tick runs on a timer, so it cannot close over state. These
  // refs are what it reads instead.
  const rowsRef = useRef<Row[]>([]);
  const verdictsRef = useRef<Map<string, Verdict>>(new Map());
  useEffect(() => { rowsRef.current = rows; }, [rows]);
  useEffect(() => { verdictsRef.current = verdicts; }, [verdicts]);

  /** Mark any working file whose domains all have answers as done. */
  const settle = useCallback(() => {
    setRows((rs) => rs.map((r) => {
      if (r.state !== 'working') return r;
      const left = r.domains.some((d) => !verdictsRef.current.has(d));
      return left ? r : { ...r, state: 'done' };
    }));
  }, []);

  /** One sweep: how deep the queue is, then the answers we still lack. */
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
        for (const [d, v] of Object.entries(res.verdicts)) {
          if (v !== null) found.set(d, v);   // only answers go in the map
        }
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
   * Read and count the picked files, and ask which of their domains we
   * already have answers for. That lookup is a read — it queues nothing
   * — so a file you have seen before shows its real numbers at once.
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
        state: 'ready', queued: 0, known, runId: null, note: '',
      }]);
    }
    if (bad.length) setNote(bad.join(' · '));
    setReading(false);
  }, []);

  /**
   * Queue what we do not already know, and open a row in the history.
   * Domains with an answer are skipped: re-uploading last month's list
   * costs one lookup, not a second resolve.
   */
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
      await api<{ id: string }>('/api/mx/runs', {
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
    } catch { /* the history is a nicety; never block the work for it */ }
    patch((r) => ({ ...r, runId }));

    const batches = chunk(todo, BATCH);
    for (let i = 0; i < batches.length; i++) {
      try {
        await api('/api/mx/domains', { method: 'POST', body: { domains: batches[i] } });
      } catch {
        patch((r) => ({ ...r,
          note: `batch ${i + 1} of ${batches.length} did not go through` }));
      }
      const got = batches[i]?.length ?? 0;
      patch((r) => ({ ...r, queued: r.queued + got }));
    }
    patch((r) => ({ ...r, state: 'working' }));
    void tick();
  }, [tick]);

  const remove = useCallback((id: string) => {
    setRows((rs) => rs.filter((r) => r.id !== id));
  }, []);

  /**
   * Fill in a run's totals once its file is done. Kept out of settle()
   * because that runs inside a state updater, which must stay pure. The
   * ref is what stops a re-render posting the same run twice.
   */
  const reported = useRef<Set<string>>(new Set());
  const [historyAt, setHistoryAt] = useState(0);   // bumped to reload the list
  useEffect(() => {
    for (const r of rows) {
      if (r.state !== 'done' || r.runId === null) continue;
      if (reported.current.has(r.runId)) continue;
      reported.current.add(r.runId);
      const id = r.runId;
      let good = 0; let dead = 0;
      for (const e of r.emailOf) {
        const v = verdictsRef.current.get(e.slice(e.indexOf('@') + 1));
        if (v === 'mx' || v === 'a') good++; else if (v === 'dead') dead++;
      }
      void api(`/api/mx/runs/${id}`, {
        method: 'POST', body: { deliverable: good, dead },
      }).then(() => setHistoryAt((n) => n + 1)).catch(() => { /* nicety */ });
    }
  }, [rows]);

  /** Per-file tallies, recomputed whenever an answer lands. */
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

  const download = useCallback((id: string) => {
    const r = rowsRef.current.find((x) => x.id === id);
    if (!r) return;
    const keep: string[] = [];
    for (let i = 0; i < r.lines.length; i++) {
      const v = verdictsRef.current.get(r.emailOf[i]!.slice(r.emailOf[i]!.indexOf('@') + 1));
      if (v === 'mx' || v === 'a') keep.push(r.lines[i]!);
    }
    const body = (r.header ? [r.header, ...keep] : keep).join('\n') + '\n';
    const url = URL.createObjectURL(new Blob([body], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = r.name.replace(/\.csv$/i, '') + '-deliverable.csv';
    a.click();
    URL.revokeObjectURL(url);
  }, []);

  const readyCount = rows.filter((r) => r.state === 'ready').length;

  return (
    // No heading here: AppShell renders the title and subtitle from the
    // maps in App.tsx. A screen that adds its own gets both.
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
              e.target.value = '';           // so the same file can be re-picked
              if (fs.length) void onPick(fs);
            }}
            className="block text-sm"
          />
          {readyCount > 1 && (
            <button
              type="button"
              onClick={() => {
                for (const r of rowsRef.current) {
                  if (r.state === 'ready') void start(r.id);
                }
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
        <p className="text-sm text-slate-500">No files yet.</p>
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
                            ? <>all {n(r.domains.length)} domains are new</>
                            : r.known === r.domains.length
                              ? <span className="text-emerald-700">
                                  already answered — Start just builds the file
                                </span>
                              : <>{n(r.known)} already answered · <strong>{n(r.domains.length - r.known)} new</strong></>}
                        </div>
                      )}
                      {r.note && <div className="text-xs text-amber-700 mt-1">{r.note}</div>}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{n(r.lines.length)}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{n(total)}</td>
                    <td className="px-4 py-3">
                      <Progress row={r} done={done} total={total} />
                    </td>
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
                          <button
                            type="button"
                            onClick={() => download(r.id)}
                            disabled={s.good === 0}
                            className="rounded-lg bg-slate-900 text-white text-sm font-medium px-3 py-2 disabled:opacity-40"
                          >
                            Download
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => remove(r.id)}
                          title="Remove this file from the list"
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
          Answers are kept, so closing this tab loses nothing — the worker carries on and
          the same file opened tomorrow is finished the moment you press Start. Domains
          with no answer are left out of the download rather than guessed at.
        </p>
      )}

      <History reloadAt={historyAt} />
    </div>
  );
}

/** What has been fed in before, newest first. */
function History({ reloadAt }: { reloadAt: number }) {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    api<{ runs: Run[] }>('/api/mx/runs')
      .then((r) => { if (live) { setRuns(r.runs); setFailed(false); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [reloadAt]);

  if (failed) return <p className="text-xs text-slate-500">Could not load the history.</p>;
  if (runs === null) return null;

  return (
    <div className="space-y-2">
      <h2 className="text-sm font-medium">Previously</h2>
      {runs.length === 0 ? (
        <p className="text-sm text-slate-500">Nothing yet. Files you start show up here.</p>
      ) : (
        <div className="rounded-xl border border-slate-200 overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-xs text-slate-500 border-b border-slate-200">
              <tr>
                <th className="text-left font-medium px-4 py-2.5">When</th>
                <th className="text-left font-medium px-4 py-2.5">File</th>
                <th className="text-right font-medium px-4 py-2.5">Addresses</th>
                <th className="text-right font-medium px-4 py-2.5">New domains</th>
                <th className="text-right font-medium px-4 py-2.5">Deliverable</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id} className="border-b border-slate-100 last:border-0">
                  <td className="px-4 py-2.5 whitespace-nowrap text-slate-500">{when(r.startedAt)}</td>
                  <td className="px-4 py-2.5 break-all">{r.filename}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{n(r.addresses)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">{n(r.newDomains)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">
                    {r.deliverable === null
                      ? <span className="text-slate-400">unfinished</span>
                      : <span className="font-medium">{n(r.deliverable)}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** "4 Dec, 09:53" — short, and in the reader's own timezone. */
function when(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  });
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

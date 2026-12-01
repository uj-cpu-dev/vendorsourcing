import { useCallback, useMemo, useRef, useState } from 'react';
import { api } from '../api';

/**
 * The MX resolver. Give it a harvest CSV, get back the addresses that can
 * actually receive mail.
 *
 * THE FILE NEVER LEAVES THIS MACHINE.
 *
 * Only the distinct domain names are posted — about 3MB of text for a
 * 440,000-row file, against 30MB for the file itself. The addresses are
 * read here, filtered here, and written back out here. The server only
 * ever learns that someone wanted to know about example.com, which is a
 * public fact anyway.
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
 *   null    nobody has asked yet, or DNS did not answer
 *
 * Only 'mx' and 'a' go into the clean file. A domain with no answer is
 * left out rather than guessed at — that is the whole reason this tab
 * exists instead of reusing the crawler's lookup, which calls a timeout a
 * dead domain and remembers it.
 */

const BATCH = 2_000;
const EMAIL = /^[^@\s]+@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

type Verdict = 'mx' | 'a' | 'dead' | null;
type Phase = 'idle' | 'reading' | 'queueing' | 'waiting' | 'ready';

interface Parsed {
  name: string;
  header: string | null;
  column: string;
  lines: string[];          // the original rows, in order
  emailOf: string[];        // the address on each row, lowercased
  domains: string[];        // distinct, sorted
  unusable: number;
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
function parse(name: string, text: string): Parsed | string {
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

export default function MxResolver() {
  const [phase, setPhase] = useState<Phase>('idle');
  const [note, setNote] = useState('');
  const [file, setFile] = useState<Parsed | null>(null);
  const [sent, setSent] = useState(0);
  const [pending, setPending] = useState<number | null>(null);
  const [verdicts, setVerdicts] = useState<Map<string, Verdict>>(new Map());
  const polling = useRef<number | null>(null);

  const stopPolling = useCallback(() => {
    if (polling.current !== null) {
      window.clearInterval(polling.current);
      polling.current = null;
    }
  }, []);

  const onPick = useCallback(async (f: File) => {
    stopPolling();
    setPhase('reading');
    setNote(`reading ${f.name}…`);
    setVerdicts(new Map());
    setSent(0);
    setPending(null);
    const text = await f.text();
    const parsed = parse(f.name, text);
    if (typeof parsed === 'string') {
      setFile(null); setPhase('idle'); setNote(parsed);
      return;
    }
    setFile(parsed);
    setPhase('queueing');
    setNote('');

    // Queue the domains in batches. One failed batch costs one batch.
    const batches = chunk(parsed.domains, BATCH);
    for (let i = 0; i < batches.length; i++) {
      try {
        await api('/api/mx/domains', {
          method: 'POST', body: { domains: batches[i] } });
      } catch {
        setNote(`batch ${i + 1} of ${batches.length} did not go through — `
          + 'the rest carried on, press Check again to retry it');
      }
      setSent((n) => n + (batches[i]?.length ?? 0));
    }
    setPhase('waiting');
    await refresh(parsed);
    polling.current = window.setInterval(() => { void refresh(parsed); }, 4000);
  }, [stopPolling]);

  /** How much is left overall, and what we know about this file's domains. */
  const refresh = useCallback(async (parsed: Parsed) => {
    try {
      const s = await api<{ pending: number }>('/api/mx/status');
      setPending(s.pending);
    } catch { /* a missed poll is not worth shouting about */ }
    try {
      const known = new Map<string, Verdict>();
      for (const part of chunk(parsed.domains, BATCH)) {
        const r = await api<{ verdicts: Record<string, Verdict> }>(
          '/api/mx/verdicts', { method: 'POST', body: { domains: part } });
        for (const [d, v] of Object.entries(r.verdicts) as [string, Verdict][]) {
          known.set(d, v);
        }
      }
      setVerdicts(known);
      const answered = [...known.values()].filter((v) => v !== null).length;
      if (answered === parsed.domains.length) {
        stopPolling();
        setPhase('ready');
      }
    } catch {
      setNote('could not read the answers back just now — still trying');
    }
  }, [stopPolling]);

  const counts = useMemo(() => {
    if (!file) return null;
    let good = 0; let dead = 0; let unknown = 0;
    for (const e of file.emailOf) {
      const v = verdicts.get(e.slice(e.indexOf('@') + 1)) ?? null;
      if (v === 'mx' || v === 'a') good++;
      else if (v === 'dead') dead++;
      else unknown++;
    }
    return { good, dead, unknown };
  }, [file, verdicts]);

  const download = useCallback(() => {
    if (!file) return;
    const keep: string[] = [];
    for (let i = 0; i < file.lines.length; i++) {
      const e = file.emailOf[i]!;
      const v = verdicts.get(e.slice(e.indexOf('@') + 1)) ?? null;
      if (v === 'mx' || v === 'a') keep.push(file.lines[i]!);
    }
    const body = (file.header ? [file.header, ...keep] : keep).join('\n') + '\n';
    const url = URL.createObjectURL(new Blob([body], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name.replace(/\.csv$/i, '') + '-deliverable.csv';
    a.click();
    URL.revokeObjectURL(url);
  }, [file, verdicts]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">MX resolver</h1>
        <p className="text-sm text-slate-500 mt-1">
          Which of a harvest list can actually receive mail. The file stays on
          this machine — only the domain names are sent.
        </p>
      </div>

      <div className="rounded-xl border border-slate-200 p-5">
        <label className="block text-sm font-medium mb-2">Choose a CSV</label>
        <input
          type="file"
          accept=".csv,text/csv,text/plain"
          disabled={phase === 'reading' || phase === 'queueing'}
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void onPick(f); }}
          className="block text-sm"
        />
        {note && <p className="text-sm text-amber-700 mt-3">{note}</p>}
      </div>

      {file && counts && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Tile n={file.lines.length} label="addresses" />
            <Tile n={file.domains.length} label="distinct domains" />
            <Tile n={counts.dead} label="cannot receive" />
            <Tile n={counts.good} label="worth sending to" />
          </div>

          <div className="rounded-xl border border-slate-200 p-5 space-y-2">
            <p className="text-sm">
              Read the column <code className="px-1 bg-slate-100 rounded">{file.column}</code>
              {file.unusable > 0 && <> · {file.unusable.toLocaleString()} rows had no usable address</>}
            </p>
            {phase === 'queueing' && (
              <p className="text-sm text-slate-500">
                queueing {sent.toLocaleString()} of {file.domains.length.toLocaleString()} domains…
              </p>
            )}
            {phase === 'waiting' && (
              <p className="text-sm text-slate-500">
                {counts.unknown.toLocaleString()} still to resolve
                {pending !== null && <> · {pending.toLocaleString()} waiting across everything queued</>}
                . This keeps going if you close the tab.
              </p>
            )}
            {phase === 'ready' && (
              <p className="text-sm text-emerald-700">Every domain in this file has an answer.</p>
            )}
            <button
              type="button"
              onClick={download}
              disabled={counts.good === 0}
              className="mt-2 rounded-lg bg-slate-900 text-white text-sm font-medium px-4 py-2 disabled:opacity-40"
            >
              Download {counts.good.toLocaleString()} deliverable rows
            </button>
            {counts.unknown > 0 && (
              <p className="text-xs text-slate-500">
                The {counts.unknown.toLocaleString()} without an answer are left out of
                that file rather than guessed at. Come back when they have one.
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function Tile({ n, label }: { n: number; label: string }) {
  return (
    <div className="rounded-xl bg-slate-50 px-4 py-3">
      <div className="text-2xl font-semibold tabular-nums">{n.toLocaleString()}</div>
      <div className="text-xs text-slate-500">{label}</div>
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpDown, Check, Columns3, Copy, ExternalLink, List, RotateCcw, SearchX, X,
} from 'lucide-react';
import { api, getAccessToken, qs } from '../api';
import type { BoardCount, Paged, Trade, Vendor } from '../types';
import SearchPicker from '../components/SearchPicker';
import JobProgress from '../components/JobProgress';
import Board from '../components/Board';
import VendorDrawer from '../components/VendorDrawer';
import {
  Button, Card, ConfidenceDots, ErrorBox, Pill, Spinner, Stat, Toggle, fmt,
} from '../components/ui';
import { EmptyState } from '../components/kit';
import { CONFIDENCE, STATUSES, STATUS_DOT, TRADE_CLASS, statusOf, tradeColour } from '../lib/vocab';

/**
 * The vendor table — where the collected work actually gets used.
 *
 * Two things it must never do: pretend an address exists when it does not, and
 * lose someone's typing. Hence blank Contact Name rather than a guess, and
 * inline edits that save on blur against a single row.
 */

interface Filters {
  q: string;
  trade: string;
  job: string;
  state: string;
  status: string;
  has_email: string;
  confidence: string;
  include: 'qualified' | 'all' | 'rejected';
  dedupe: boolean;
  sort: string;
}

/**
 * Default to contractors we can actually email.
 *
 * A list led by rows with no address is a list of things you cannot act on.
 * Those rows are vendors whose websites the crawler has not reached yet — they
 * arrive on their own once the worker gets to them, so the page reports how
 * many are pending rather than mixing them in.
 */
const EMPTY: Filters = {
  q: '', trade: '', job: '', state: '', status: '', has_email: 'yes', confidence: '',
  include: 'qualified', dedupe: true, sort: 'rank',
};

export default function Vendors({ isAdmin, watchJobId, onCloseWatch }: {
  isAdmin: boolean;
  /** A search just started, or one was picked to watch. Rendered above the
   *  list, because that is where its results land. */
  watchJobId: string | null;
  onCloseWatch: () => void;
}) {
  const [f, setF] = useState<Filters>(EMPTY);
  const [page, setPage] = useState(0);
  const [data, setData] = useState<Paged<Vendor> | null>(null);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [exporting, setExporting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [awaiting, setAwaiting] = useState(0);
  /**
   * Table or board. Kept in localStorage rather than in the URL because it is
   * a preference, not a place — you want the view you last chose, and you do
   * not want to send someone a link that silently changes their layout.
   */
  const [view, setView] = useState<'table' | 'board'>(() => {
    try { return localStorage.getItem('vs.view') === 'board' ? 'board' : 'table'; }
    catch { return 'table'; }
  });
  const setViewPersisted = (v: 'table' | 'board') => {
    setView(v);
    try { localStorage.setItem('vs.view', v); } catch { /* private browsing */ }
  };
  /** Which contractor's drawer is open. One at a time, by id not by object,
   *  so the drawer always re-reads rather than showing a stale copy. */
  const [openId, setOpenId] = useState<string | null>(null);

  const LIMIT = 50;

  const query = qs({
    q: f.q, trade: f.trade, job: f.job, state: f.state, status: f.status,
    has_email: f.has_email, confidence: f.confidence,
    include: f.include, dedupe: f.dedupe, sort: f.sort,
    limit: LIMIT, offset: page * LIMIT,
  });

  const load = useCallback(async () => {
    try { setData(await api<Paged<Vendor>>(`/api/vendors${query}`)); }
    catch (err) { setError(err); }
  }, [query]);

  useEffect(() => {
    const t = setTimeout(() => { void load(); }, 200);
    return () => clearTimeout(t);
  }, [load]);

  useEffect(() => {
    void api<Trade[]>('/api/trades').then((t) => setTrades(t.filter((x) => x.active)), () => {});
  }, []);

  // How many qualified contractors have no address yet. Not an error state —
  // it is the crawl queue, and it drains by itself.
  useEffect(() => {
    void api<Paged<Vendor>>('/api/vendors?has_email=no&limit=1')
      .then((d) => setAwaiting(d.total), () => {});
  }, [data]);

  /**
   * Outreach counts for the summary strip.
   *
   * Whole-org and unfiltered ON PURPOSE, unlike the row count beside them.
   * "Emailed" has to mean "emailed", not "emailed, among plumbers in
   * Jacksonville with a high-confidence address" — a headline number that
   * silently reacts to a filter is how people come away with a wrong figure
   * they are confident about. The strip says so in its own labels.
   */
  const [board, setBoard] = useState<BoardCount[] | null>(null);
  useEffect(() => {
    void api<BoardCount[]>('/api/vendors/board').then(setBoard, () => {});
  }, [data]);
  const at = (id: string) => board?.find((b) => b.status === id)?.n ?? null;
  const sum = (...ids: string[]) => board === null
    ? null : ids.reduce((n, id) => n + (at(id) ?? 0), 0);

  const set = <K extends keyof Filters>(k: K, v: Filters[K]) => {
    // Clearing the selection is deliberate: a tick you made on a row you can
    // no longer see is a tick you did not mean to act on.
    setF((prev) => ({ ...prev, [k]: v })); setPage(0); setSelected(new Set());
  };

  /**
   * Mark a whole selection at once. You send forty emails in a sitting, and
   * updating them one dropdown at a time is how a tracker stops being kept up
   * to date.
   */
  async function bulkMark(status: string) {
    setBulkBusy(true); setError(null);
    try {
      await api('/api/vendors/outreach/bulk', {
        method: 'POST',
        body: { vendor_ids: [...selected], status },
      });
      setSelected(new Set());
      await load();
    } catch (err) { setError(err); }
    finally { setBulkBusy(false); }
  }

  /**
   * The export has to carry the Authorization header, so it cannot be a plain
   * <a href>. Fetch it, hand the browser a blob, revoke the object URL — the
   * download gets the server's filename and the token never enters a URL.
   */
  async function exportCsv() {
    setExporting(true); setError(null);
    try {
      const res = await fetch(`/api/vendors/export.csv${query}`, {
        headers: { authorization: `Bearer ${getAccessToken() ?? ''}` },
      });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vendors_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) { setError(err); }
    finally { setExporting(false); }
  }

  const total = data?.total ?? 0;
  const pages = Math.ceil(total / LIMIT);

  // Whether anything has been changed from the default view. Drives whether
  // "Reset all" is offered at all — a reset button next to untouched filters
  // is a control that does nothing, which teaches people to ignore buttons.
  const dirty = f.q !== EMPTY.q || f.trade !== EMPTY.trade || f.job !== EMPTY.job
    || f.state !== EMPTY.state || f.status !== EMPTY.status
    || f.has_email !== EMPTY.has_email || f.confidence !== EMPTY.confidence
    || f.include !== EMPTY.include || f.dedupe !== EMPTY.dedupe
    || f.sort !== EMPTY.sort;

  return (
    <div className="space-y-4">
      {watchJobId && (
        <JobProgress jobId={watchJobId} isAdmin={isAdmin}
                     onDone={load} onClose={onCloseWatch} />
      )}

      {/*
        The summary strip.

        Contractors was the one tab with no headline numbers at all — it opened
        straight into a filter toolbar, which is a control panel rather than an
        answer. Same four tints and the same house order as Overview's cards
        and Sourcing's cost summary, so the three screens read as one product.
      */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat tint="mint" label="Showing" value={data ? fmt(total) : '—'}
              hint={dirty ? 'matching your filters' : 'with an email address'} />
        <Stat tint="amber" label="Written to" value={fmt(sum('emailed','replied','meeting','bid_received','hired'))}
              hint="across the whole org" />
        <Stat tint="rose" label="Replied" value={fmt(sum('replied','meeting','bid_received','hired'))}
              hint="or further along" />
        <Stat tint="sky" label="Waiting on a website" value={fmt(awaiting)}
              hint="free — the helper reads these on its own" />
      </div>

      <Card
        // No title: the shell's header already says "Contractors", and a page
        // that names itself twice is the clutter this rebuild is removing.
        //
        // The count stays, because it has to name what it counted. With the
        // address filter on by default, "24 qualified" reads as "we only found
        // 24" when the real number is 73 — 24 of which have an address so far.
        subtitle={data
          ? [
              `${fmt(total)}`,
              f.has_email === 'yes' ? 'with an email address'
                : f.has_email === 'no' ? 'still waiting to be crawled'
                : f.include === 'rejected' ? 'below your thresholds'
                : f.include === 'all' ? 'found in total'
                : 'meeting your thresholds',
              f.dedupe ? '· one row per company' : null,
            ].filter(Boolean).join(' ')
          : undefined}
        actions={
          <div className="flex items-center gap-2">
            {/* Two views of the same data, so the switch is a segmented
                control rather than two separate buttons — it has to read as
                "one of these", not "do one of these". */}
            <div role="group" aria-label="How to show contractors"
                 className="flex gap-0.5 rounded-xl bg-ink-100 p-1">
              {([['table', 'List', List], ['board', 'Board', Columns3]] as const)
                .map(([id, label, Icon]) => (
                <button key={id} onClick={() => setViewPersisted(id)}
                        aria-pressed={view === id}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5
                                    text-[13px] font-medium transition-all duration-150 ${
                          view === id
                            ? 'bg-white text-ink-900 shadow-[0_1px_2px_rgba(17,24,39,0.06)]'
                            : 'text-ink-500 hover:text-ink-900'}`}>
                  <Icon size={13} aria-hidden />
                  {label}
                </button>
              ))}
            </div>
            <Button onClick={exportCsv} disabled={exporting || total === 0}>
              {exporting ? <Spinner label="Preparing…" /> : `Download CSV (${fmt(total)})`}
            </Button>
          </div>
        }
      >
        <div className="space-y-3">
          <div data-tour="filters" className="flex flex-wrap items-center gap-2">
            <input value={f.q} onChange={(e) => set('q', e.target.value)}
                   placeholder="Search name or website…"
                   className="h-9 w-56 rounded-lg border border-ink-200 bg-white px-3
                              text-[13px] transition-colors duration-150
                              placeholder:text-ink-300 hover:border-ink-300
                              focus:border-brand-600 focus:outline-none" />

            <Select value={f.trade} onChange={(v) => set('trade', v)} label="All trades"
                    options={trades.map((t) => ({ value: t.id, label: t.label }))} />

            <SearchPicker value={f.job} onChange={(v) => set('job', v)} />

            <Select value={f.has_email} onChange={(v) => set('has_email', v)} label="Any address"
                    options={[{ value: 'yes', label: 'Has an address' },
                              { value: 'no',  label: 'No address yet' }]} />

            <Select value={f.confidence} onChange={(v) => set('confidence', v)} label="Any confidence"
                    options={[{ value: 'HIGH', label: 'High confidence' },
                              { value: 'MEDIUM', label: 'Medium' },
                              { value: 'LOW', label: 'Low' }]} />

            <Select value={f.status} onChange={(v) => set('status', v)} label="Any status"
                    options={STATUSES.map((s) => ({ value: s.id, label: s.label }))} />

            {/* Sort sits apart from the filters, with an icon, because it is
                the one control that changes the ORDER rather than the SET.
                Grouped with them it read as another filter. */}
            <span className="ml-auto inline-flex h-9 items-center gap-1.5 rounded-lg border
                             border-ink-200 bg-white pl-3 transition-colors duration-150
                             hover:border-ink-300">
              <ArrowUpDown size={14} className="shrink-0 text-ink-400" aria-hidden />
              <select value={f.sort} onChange={(e) => set('sort', e.target.value)}
                      aria-label="Sort contractors"
                      className="h-9 rounded-lg pr-2.5 text-[13px] font-medium text-ink-700
                                 focus:outline-none">
                <option value="rank">Best first</option>
                <option value="reviews">Most reviews</option>
                <option value="rating">Highest rated</option>
                <option value="name">Name A–Z</option>
                <option value="recent">Newest</option>
              </select>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-sm">
            <div className="flex gap-0.5 rounded-xl bg-ink-100 p-1">
              {(['qualified', 'all', 'rejected'] as const).map((k) => (
                <button key={k} onClick={() => set('include', k)}
                  aria-pressed={f.include === k}
                  className={`rounded-lg px-3 py-1.5 text-[13px] font-medium
                              transition-all duration-150 ${
                    f.include === k
                      ? 'bg-white text-ink-900 shadow-[0_1px_2px_rgba(17,24,39,0.06)]'
                      : 'text-ink-500 hover:text-ink-900'}`}>
                  {k === 'qualified' ? 'Best matches'
                    : k === 'all' ? 'All results' : 'Maybe matches'}
                </button>
              ))}
            </div>

            <Toggle checked={f.dedupe} onChange={(v) => set('dedupe', v)}
                    label="Hide duplicates"
                    hint={f.dedupe ? 'one row per company' : 'showing every address'} />

            {dirty && (
              <button onClick={() => { setF(EMPTY); setPage(0); setSelected(new Set()); }}
                      className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs
                                 font-medium text-ink-600 transition hover:bg-ink-100
                                 hover:text-ink-900">
                <RotateCcw size={13} aria-hidden />
                Reset all
              </button>
            )}
          </div>

          {f.include === 'rejected' && (
            <p className="rounded-md border border-ink-200 bg-ink-50 px-3 py-2 text-xs text-ink-700">
              These were found and kept but fall below your current rating or
              review thresholds. Lower the thresholds in Settings to move them
              across — it costs nothing at Google, they are already paid for.
            </p>
          )}

          {error != null && <ErrorBox error={error} onRetry={() => void load()} />}

          {awaiting > 0 && f.has_email === 'yes' && (
            <p className="rounded-md border border-ink-200 bg-ink-50 px-3 py-2 text-xs text-ink-700">
              <strong className="nums">{fmt(awaiting)}</strong> more contractors have
              been found but their websites have not been read yet — the worker
              collects those automatically, at no cost.{' '}
              <button onClick={() => set('has_email', '')}
                      className="underline hover:text-ink-900">Show them anyway</button>
            </p>
          )}

          <BulkBar count={selected.size} busy={bulkBusy}
                   onMark={(id) => void bulkMark(id)}
                   onClear={() => setSelected(new Set())} />

          {view === 'board' ? (
            <Board isAdmin={isAdmin} onOpen={setOpenId} />
          ) : !data ? <Spinner label="Loading…" />
            : data.rows.length === 0 ? (
                <EmptyState
                  icon={<SearchX size={20} aria-hidden />}
                  title="Nothing matches those filters"
                  body="Try widening the quality bar, clearing the trade, or turning off the address filter."
                  action={dirty ? (
                    <Button variant="secondary"
                            onClick={() => { setF(EMPTY); setPage(0); setSelected(new Set()); }}>
                      Reset all filters
                    </Button>
                  ) : undefined} />
              )
            : <VendorTable rows={data.rows} isAdmin={isAdmin} onSaved={load}
                           selected={selected} onSelect={setSelected}
                           onOpen={setOpenId}
                           sort={f.sort} onSort={(v) => set('sort', v)} />}

          {view === 'table' && pages > 1 && (
            <div className="flex items-center justify-between text-sm">
              <span className="nums text-ink-600">
                {fmt(page * LIMIT + 1)}–{fmt(Math.min((page + 1) * LIMIT, total))} of {fmt(total)}
              </span>
              <div className="flex gap-2">
                <Button variant="secondary" disabled={page === 0}
                        onClick={() => setPage((p) => p - 1)}>Previous</Button>
                <Button variant="secondary" disabled={page >= pages - 1}
                        onClick={() => setPage((p) => p + 1)}>Next</Button>
              </div>
            </div>
          )}
        </div>
      </Card>

      {openId && (
        <VendorDrawer vendorId={openId} isAdmin={isAdmin}
                      onClose={() => setOpenId(null)}
                      onChanged={load} />
      )}
    </div>
  );
}

/**
 * The bulk toolbar, Gmail-style: absent until you select something, then it
 * takes over the top of the list and stays there while you scroll.
 *
 * Previously the same actions sat in a bar that scrolled away, so selecting
 * forty rows and scrolling to check them lost you the buttons. Sticky keeps
 * the action next to the thing being acted on.
 *
 * It is `aria-live` so a screen reader announces the count as it changes,
 * rather than the user discovering after the fact that they have 40 rows
 * selected.
 */
function BulkBar({ count, busy, onMark, onClear }: {
  count: number; busy: boolean;
  onMark: (status: string) => void; onClear: () => void;
}) {
  if (count === 0) return null;
  return (
    <div role="region" aria-label="Actions for selected contractors"
         className="sticky top-0 z-30 flex flex-wrap items-center gap-3 rounded-xl
                    bg-ink-900 px-4 py-2.5 text-[13px] text-white
                    shadow-[0_8px_24px_-8px_rgba(17,24,39,0.4)]
                    motion-safe:animate-[slideDown_200ms_ease-out]">
      <span aria-live="polite" className="nums font-semibold">
        {fmt(count)} selected
      </span>

      <span className="hidden text-xs text-white/60 sm:inline">Mark them as</span>

      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        {STATUSES.map((st) => (
          <button key={st.id} disabled={busy} onClick={() => onMark(st.id)}
                  title={st.help}
                  className="rounded-full bg-white/10 px-3 py-1.5 text-xs font-medium
                             transition hover:bg-white/25 disabled:opacity-50">
            {busy ? '…' : st.label}
          </button>
        ))}
        <button onClick={onClear} aria-label="Clear selection"
                className="ml-1 rounded-full p-1.5 transition hover:bg-white/20">
          <X size={14} aria-hidden />
        </button>
      </div>
    </div>
  );
}

/**
 * The contractor table.
 *
 * `table-fixed` with an explicit colgroup is the whole robustness story here.
 * With auto layout a single long name — "Precision Plumbing, Heating, Cooling
 * & Dirtworks" — widens its column and squeezes every other one, so the table
 * reflows differently on every page of results. Fixed widths mean the layout
 * is decided by the design, not by whichever contractor has the longest name.
 */
const COLS = [
  { key: 'check',   w: 'w-10',  label: '' },
  { key: 'company', w: 'w-auto', label: 'Company', sort: 'name' },
  { key: 'trade',   w: 'w-32',  label: 'Trade' },
  // w-28 was 112px, and 24px of that is padding. "13,689 reviews" needs about
  // ninety, so every four-figure review count wrapped to a second line and
  // made that one row taller than its neighbours — which is most of what read
  // as "the table is not aligned".
  { key: 'rating',  w: 'w-32',  label: 'Rating', sort: 'rating', align: 'right' },
  { key: 'email',   w: 'w-72',  label: 'Email' },
  { key: 'area',    w: 'w-32',  label: 'Area' },
  { key: 'status',  w: 'w-36',  label: 'Status' },
  { key: 'notes',   w: 'w-44',  label: 'Notes' },
] as const;

/**
 * The shared first-line band.
 *
 * Every column's PRIMARY value sits in a 28px row and is centred in it: the
 * company name, the trade pill, the rating, the address, the area, the status
 * pill, the note field. Secondary text hangs below.
 *
 * Without this each cell was `align-top` with its own font size, so seven
 * columns started at the same pixel but seven different baselines — the name
 * at 14px, the area at 12px, the pill at 22px tall. Aligning the tops of
 * boxes is not the same as aligning what is written in them, and the eye
 * reads the second one.
 */
const BAND = 'flex h-7 items-center';

/** Stable two-letter mark. Cheaper to scan than a full name at a glance. */
function initials(name: string): string {
  const words = name.replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/);
  if (words.length === 0) return '?';
  if (words.length === 1) return (words[0] ?? '').slice(0, 2).toUpperCase();
  return ((words[0]?.[0] ?? '') + (words[1]?.[0] ?? '')).toUpperCase();
}

function VendorTable({ rows, isAdmin, onSaved, selected, onSelect, sort, onSort, onOpen }: {
  rows: Vendor[]; isAdmin: boolean; onSaved: () => void;
  selected: Set<string>; onSelect: (s: Set<string>) => void;
  sort: string; onSort: (s: string) => void;
  onOpen: (id: string) => void;
}) {
  const allShown = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const toggleAll = () => {
    const next = new Set(selected);
    // Only the rows on THIS page — "select all" silently selecting 70,000
    // invisible rows is how bulk actions become frightening.
    if (allShown) rows.forEach((r) => next.delete(r.id));
    else rows.forEach((r) => next.add(r.id));
    onSelect(next);
  };
  const toggleOne = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id); else next.add(id);
    onSelect(next);
  };

  return (
    <div className="overflow-x-auto rounded-xl border border-ink-200">
      <table className="w-full table-fixed text-left text-sm">
        <colgroup>
          {COLS.map((c) => <col key={c.key} className={c.w} />)}
        </colgroup>
        <thead data-tour="list-head" className="border-b border-ink-200 bg-ink-50">
          <tr>
            <th className="px-3 py-3">
              <input type="checkbox" checked={allShown} onChange={toggleAll}
                     aria-label="Select all on this page"
                     className="accent-brand-500" />
            </th>
            {COLS.slice(1).map((c) => {
              const sortable = 'sort' in c && c.sort;
              const active = sortable && sort === c.sort;
              return (
                <th key={c.key}
                    className={`px-3 py-3 text-[11px] font-semibold uppercase tracking-[0.05em]
                                ${'align' in c && c.align === 'right' ? 'text-right' : ''}
                                ${active ? 'text-brand-700' : 'text-ink-400'}`}>
                  {sortable ? (
                    <button onClick={() => onSort(c.sort as string)}
                            className="inline-flex items-center gap-1 uppercase
                                       hover:text-ink-900">
                      {c.label}
                      <span aria-hidden className={active ? '' : 'opacity-0'}>↓</span>
                    </button>
                  ) : c.label}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((v, i) => (
            <VendorRow key={v.id} v={v} isAdmin={isAdmin} onSaved={onSaved}
                       first={i === 0} onOpen={() => onOpen(v.id)}
                       checked={selected.has(v.id)} onToggle={() => toggleOne(v.id)} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Copy-to-clipboard with confirmation. The address is the deliverable — the
 *  most common thing anyone wants to do with this table is take one. */
function CopyEmail({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={() => {
        void navigator.clipboard?.writeText(address).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        });
      }}
      title={copied ? 'Copied' : `Copy ${address}`}
      aria-label={copied ? 'Copied' : `Copy ${address}`}
      // Icon-only at rest so the address stays the widest thing in the cell;
      // the word "Copy" appears on hover and on keyboard focus, so it is
      // discoverable without a mouse.
      className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px]
                  font-medium transition ${
        copied ? 'bg-emerald-50 text-emerald-700'
               : 'text-ink-400 hover:bg-ink-100 hover:text-ink-800 focus-visible:bg-ink-100'}`}>
      {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
      <span className={copied
        ? 'inline'
        : 'hidden group-hover:inline group-focus-within:inline'}>
        {copied ? 'Copied' : 'Copy'}
      </span>
    </button>
  );
}

function VendorRow({ v, isAdmin, onSaved, checked, onToggle, first, onOpen }: {
  v: Vendor; isAdmin: boolean; onSaved: () => void;
  checked: boolean; onToggle: () => void;
  onOpen: () => void;
  /** The tour points at the first row's status pill; only one element may
   *  carry the anchor or querySelector picks an arbitrary one. */
  first: boolean;
}) {
  const [status, setStatus] = useState(v.outreach_status ?? 'not_contacted');
  const [notes, setNotes] = useState(v.notes ?? '');

  /**
   * Re-sync when the row's data changes underneath us.
   *
   * THE BUG: change a status in the drawer and the list did not follow until
   * a full page reload. The list was re-fetching correctly the whole time —
   * `<VendorDrawer onChanged={load} />` — but `useState`'s initialiser runs
   * ONCE PER MOUNT, and the refreshed row keeps its React key, so it never
   * remounts and the stale local copy kept winning.
   *
   * This is derived state, not a caching problem: React Query would not have
   * fixed it. The guard matters — without comparing first, every keystroke in
   * the note field would be reverted by the next background poll.
   */
  useEffect(() => {
    setStatus(v.outreach_status ?? 'not_contacted');
  }, [v.id, v.outreach_status]);

  useEffect(() => {
    // Notes only, and only when the server's value actually moved. Someone
    // may be mid-sentence in this field while a poll lands.
    setNotes((cur) => (cur === (v.notes ?? '') ? cur : (v.notes ?? '')));
  }, [v.id, v.notes]);

  /** A brief highlight so a change made elsewhere is visible here. */
  const [flashRow, setFlashRow] = useState(false);
  const firstStatus = useRef(true);
  useEffect(() => {
    if (firstStatus.current) { firstStatus.current = false; return; }
    setFlashRow(true);
    const t = setTimeout(() => setFlashRow(false), 1200);
    return () => clearTimeout(t);
  }, [v.outreach_status]);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  // "Saved ✓" that fades. Confirmation matters more than it looks: an edit
  // that saves silently is indistinguishable from one that did not save.
  const [saved, setSaved] = useState(false);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flash = () => {
    setSaved(true);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setSaved(false), 2000);
  };
  useEffect(() => () => { if (flashTimer.current) clearTimeout(flashTimer.current); }, []);

  async function save(patch: Record<string, unknown>) {
    setSaving(true); setFailed(false);
    try {
      await api(`/api/vendors/${v.id}/outreach`, { method: 'PATCH', body: patch });
      onSaved();
    } catch { setFailed(true); }
    finally { setSaving(false); }
  }

  const rating = v.rating ? Number(v.rating) : null;
  const area = [v.city, v.state].filter(Boolean).join(', ');

  return (
    // A background change on hover, not a shadow. `position: relative` on a
    // `<tr>` is not reliably honoured across browsers, so the old lift drew
    // its shadow in the wrong place about as often as not.
    <tr className={`group border-b border-ink-100 transition-colors duration-150 last:border-0 ${
      flashRow ? 'bg-brand-100/70'
      : checked ? 'bg-brand-50/60'
              : v.qualified ? 'hover:bg-ink-50' : 'bg-ink-50/40 hover:bg-ink-100/70'}`}>

      <td className="px-3 py-3 align-top">
        <div className={BAND}>
          <input type="checkbox" checked={checked} onChange={onToggle}
                 aria-label={`Select ${v.name}`}
                 className="accent-brand-500" />
        </div>
      </td>

      {/* ------------------------------------------------------- company */}
      <td className="px-3 py-3 align-top">
        <div className="flex items-start gap-2.5">
          <span aria-hidden
                className="flex h-10 w-10 shrink-0 items-center justify-center
                           rounded-lg bg-ink-100 text-sm font-semibold text-ink-600">
            {initials(v.name)}
          </span>
          <div className="min-w-0 flex-1">
            {/* truncate + title: a long name must not widen the column, but it
                must still be readable on hover. */}
            <div className={BAND}>
              <button onClick={onOpen} title={`Open ${v.name}`}
                      className="block w-full truncate text-left font-medium text-ink-900
                                 underline-offset-2 transition hover:text-brand-700
                                 hover:underline focus:outline-none focus-visible:underline">
                {v.name}
              </button>
            </div>
            <div className="flex items-center gap-1.5 text-xs text-ink-400">
              {v.phone && <span className="nums truncate">{v.phone}</span>}
              {v.phone && v.website && <span aria-hidden>·</span>}
              {v.website && (
                <a href={v.website} target="_blank" rel="noopener noreferrer nofollow"
                   className="inline-flex shrink-0 items-center gap-0.5 underline
                              hover:text-ink-700">
                  site <ExternalLink size={10} aria-hidden />
                </a>
              )}
              {!v.phone && !v.website && <span className="text-ink-300">—</span>}
            </div>
            {!v.qualified && v.reject_reason && (
              <div className="mt-1">
                <Pill tone="warn">below bar: {v.reject_reason}</Pill>
              </div>
            )}
          </div>
        </div>
      </td>

      {/* --------------------------------------------------------- trade */}
      <td className="px-3 py-3 align-top">
        <div className={BAND}>
          {v.trade_label ? (
            <span className={`inline-block max-w-full truncate rounded-full border px-2.5 py-0.5
                              text-xs font-medium ${TRADE_CLASS[tradeColour(v.trade_key)]}`}
                  title={v.trade_label}>
              {v.trade_label}
            </span>
          ) : <span className="text-ink-300">—</span>}
        </div>
      </td>

      {/* -------------------------------------------------------- rating */}
      <td className="px-3 py-3 text-right align-top">
        {rating !== null ? (
          <div className="flex flex-col items-end">
            <span className={`nums gap-1 font-semibold text-ink-900 ${BAND}`}>
              <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden
                   className={rating >= 4.8 ? 'fill-amber-400' : 'fill-ink-300'}>
                <path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.9L12 17.8 5.8 21l1.2-6.9-5-4.9
                         6.9-1z" />
              </svg>
              {rating.toFixed(1)}
            </span>
            <span className="nums whitespace-nowrap text-xs text-ink-400">
              {fmt(v.reviews)} review{v.reviews === 1 ? '' : 's'}
            </span>
          </div>
        ) : <span className={`text-ink-300 justify-end ${BAND}`}>—</span>}
      </td>

      {/* --------------------------------------------------------- email */}
      <td className="px-3 py-3 align-top">
        {v.best_email ? (
          <>
            {/* The link is `min-w-0 truncate` but NOT `flex-1`. With flex-1 it
                grew to fill the column and shoved the copy button to the far
                right, forty pixels from the address it copies — which is what
                made that column look broken. Now the button follows the text. */}
            <div className={`gap-1 ${BAND}`}>
              <a href={`mailto:${v.best_email}`} title={v.best_email}
                 className="min-w-0 truncate text-ink-900 hover:text-brand-600
                            hover:underline">
                {v.best_email}
              </a>
              <CopyEmail address={v.best_email} />
            </div>
            <div className="flex items-center gap-2">
              {v.best_email_confidence && (
                <ConfidenceDots
                  level={CONFIDENCE[v.best_email_confidence].dots}
                  help={CONFIDENCE[v.best_email_confidence].help} />
              )}
              {v.best_email_source && (
                <a href={v.best_email_source} target="_blank"
                   rel="noopener noreferrer nofollow"
                   className="inline-flex items-center gap-0.5 text-[11px] text-ink-400
                              underline hover:text-ink-700">
                  Source <ExternalLink size={9} aria-hidden />
                </a>
              )}
            </div>
          </>
        ) : (
          <span className={`text-xs text-ink-400 ${BAND}`}>
            {v.website ? 'not read yet' : <span className="text-ink-300">—</span>}
          </span>
        )}
      </td>

      {/* `${city}, ${state}` printed the literal string "null" for every
          non-US row, because outside the States there is no state_code and
          template literals stringify null happily. Join the parts that exist. */}
      <td className="px-3 py-3 align-top text-xs text-ink-600">
        <div className={BAND}>
          {area ? <span className="truncate" title={area}>{area}</span>
                : <span className="text-ink-300">—</span>}
        </div>
      </td>

      <td className="px-3 py-3 align-top" data-tour={first ? 'status' : undefined}>
        <div className={BAND}>
          <StatusPill value={status} disabled={!isAdmin || saving} failed={failed}
                      onChange={(next) => { setStatus(next); void save({ status: next }); }} />
        </div>
      </td>

      <td className="px-3 py-3 align-top">
        {/* A visible border, always. The old field was borderless until hover,
            which made an editable cell look like static text — people did not
            know they could type here. */}
        <input
          value={notes}
          disabled={!isAdmin}
          onChange={(e) => setNotes(e.target.value)}
          // Saves on blur, not per keystroke: one request per edit, and the
          // field keeps what you typed if the request fails.
          onBlur={() => {
            if (notes !== (v.notes ?? '')) void save({ notes }).then(() => flash());
          }}
          placeholder="Click to add a note…"
          aria-label={`Note for ${v.name}`}
          className={`h-7 w-full rounded-md border bg-white px-2 text-xs
                      placeholder:text-ink-300 focus:outline-none focus:ring-2
                      focus:ring-brand-400/40 ${
            failed ? 'border-accent-300 bg-accent-50' : 'border-ink-200 focus:border-brand-400'}`}
        />
        <span aria-live="polite" className="block h-3.5">
          {failed ? (
            <span className="text-[10px] font-medium text-accent-600">Not saved — try again</span>
          ) : saved ? (
            <span className="inline-flex items-center gap-0.5 text-[10px] text-emerald-600
                             motion-safe:animate-[fadeOut_2s_ease-out_forwards]">
              <Check size={10} aria-hidden /> Saved
            </span>
          ) : null}
        </span>
      </td>
    </tr>
  );
}

function Select({ value, onChange, label, options }: {
  value: string; onChange: (v: string) => void; label: string;
  options: { value: string; label: string }[];
}) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}
            className="h-9 rounded-lg border border-ink-200 bg-white px-2.5 text-[13px]
                       text-ink-700 transition-colors duration-150 hover:border-ink-300
                       focus:border-brand-600 focus:outline-none">
      <option value="">{label}</option>
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  );
}

/**
 * Status as a coloured pill that opens a menu.
 *
 * A `<select>` was correct and unreadable: every row showed the same grey box,
 * so scanning forty rows for "which of these have I emailed" meant reading
 * forty small strings. Colour does that job at a glance, which was the point
 * of the brief.
 *
 * What it must NOT lose, and what a naive pill would: this is still a control
 * that changes data. So the pill is a real `<button>` with `aria-haspopup`,
 * the menu is a listbox with roving focus, Escape closes it, and the current
 * value is announced. A pretty div would have looked identical and been
 * invisible to a screen reader.
 *
 * The brief asked for a "Meeting booked" status. There is no such value in the
 * schema — migration 004 allows exactly five — so rather than show a status
 * that cannot be saved, the five real ones are used with clearer labels.
 * Adding "meeting" is a one-line migration and belongs with Batch 2's board,
 * where it earns its keep as a column.
 */
const PILL_TONE: Record<string, string> = {
  grey:   'bg-ink-100 text-ink-700 ring-ink-200 hover:bg-ink-200',
  green:  'bg-emerald-100 text-emerald-800 ring-emerald-200 hover:bg-emerald-200',
  blue:   'bg-blue-100 text-blue-800 ring-blue-200 hover:bg-blue-200',
  violet: 'bg-violet-100 text-violet-800 ring-violet-200 hover:bg-violet-200',
  amber:  'bg-amber-100 text-amber-900 ring-amber-200 hover:bg-amber-200',
  'green-dark': 'bg-emerald-600 text-white ring-emerald-700 hover:bg-emerald-700',
  red:    'bg-red-100 text-red-800 ring-red-200 hover:bg-red-200',
};


function StatusPill({ value, disabled, failed, onChange }: {
  value: string; disabled: boolean; failed: boolean;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [justChanged, setJustChanged] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const current = statusOf(value);

  // Click-away and Escape. Without both, a menu opened by accident is a menu
  // you have to click a real option to escape from — which is how people end
  // up setting a status they did not mean to.
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', key);
    };
  }, [open]);

  const pick = (id: string) => {
    setOpen(false);
    if (id === value) return;
    onChange(id);
    // A brief glow, so the change registers as having happened. Suppressed
    // under prefers-reduced-motion by the motion-safe: prefix.
    setJustChanged(true);
    setTimeout(() => setJustChanged(false), 600);
  };

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Status: ${current.label}. ${current.help} Click to change.`}
        className={`inline-flex w-full items-center justify-between gap-1 rounded-full
                    px-2.5 py-1 text-xs font-medium ring-1 transition
                    disabled:cursor-not-allowed disabled:opacity-60
                    focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500
                    ${PILL_TONE[current.tone]}
                    ${failed ? 'ring-2 ring-accent-400' : ''}
                    ${justChanged ? 'motion-safe:animate-[pulseGlow_600ms_ease-out]' : ''}`}>
        <span className="truncate">{current.label}</span>
        {!disabled && <span aria-hidden className="text-[9px] opacity-60">▾</span>}
      </button>

      {open && (
        <ul role="listbox" aria-label="Choose a status"
            className="absolute right-0 z-40 mt-1 w-48 overflow-hidden rounded-xl border
                       border-ink-200 bg-white py-1 shadow-lg">
          {STATUSES.map((st) => (
            <li key={st.id}>
              <button
                type="button"
                role="option"
                aria-selected={st.id === value}
                onClick={() => pick(st.id)}
                className={`flex w-full items-start gap-2 px-3 py-2 text-left text-xs
                            transition hover:bg-ink-50 ${
                  st.id === value ? 'bg-ink-50 font-semibold' : ''}`}>
                <span aria-hidden
                      className={`mt-1 h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[st.tone]}`} />
                <span className="min-w-0">
                  <span className="block text-ink-900">{st.label}</span>
                  <span className="block text-[10px] leading-tight text-ink-500">
                    {st.help}
                  </span>
                </span>
                {st.id === value && <Check size={13} className="ml-auto shrink-0 text-brand-600" aria-hidden />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

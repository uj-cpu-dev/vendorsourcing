import { useEffect, useState } from 'react';
import { api } from '../api';
import type { SearchSummary } from '../types';
import { fmt } from './ui';

/**
 * "Which contractors did that search find?"
 *
 * Replaces the separate Searches tab. A search is not a thing you look at for
 * its own sake — it is a way of slicing the contractor list, so it belongs as
 * a filter on that list rather than as a screen of its own.
 */
export default function SearchPicker({ value, onChange }: {
  value: string; onChange: (id: string) => void;
}) {
  const [searches, setSearches] = useState<SearchSummary[] | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    void api<SearchSummary[]>('/api/searches?limit=50').then(setSearches, () => setSearches([]));
  }, []);

  const chosen = searches?.find((s) => s.id === value);

  return (
    <div className="relative">
      <button onClick={() => setOpen(!open)}
              className={`rounded-md border px-2.5 py-1.5 text-sm ${
                value ? 'border-ink-900 bg-ink-900 text-white'
                      : 'border-ink-200 bg-white text-ink-800 hover:border-ink-400'}`}>
        {chosen
          ? `From ${new Date(chosen.created_at).toLocaleDateString('en-US',
              { month: 'short', day: 'numeric' })} search`
          : 'Any search'}
        <span className="ml-1.5 text-xs opacity-60">▾</span>
      </button>

      {open && (
        <>
          {/* Click-away layer. Cheaper and more reliable than a document
              listener that has to be torn down on unmount. */}
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute left-0 z-20 mt-1 max-h-96 w-[26rem] overflow-y-auto
                          rounded-lg border border-ink-200 bg-white shadow-lg">
            <button onClick={() => { onChange(''); setOpen(false); }}
                    className="w-full border-b border-ink-100 px-3 py-2 text-left text-sm
                               hover:bg-ink-50">
              <span className="font-medium">All contractors</span>
              <span className="ml-2 text-xs text-ink-400">every search combined</span>
            </button>

            {!searches ? (
              <p className="px-3 py-4 text-sm text-ink-400">Loading…</p>
            ) : searches.length === 0 ? (
              <p className="px-3 py-4 text-sm text-ink-400">No searches yet.</p>
            ) : searches.map((s) => (
              <button key={s.id}
                      onClick={() => { onChange(s.id); setOpen(false); }}
                      className={`w-full border-b border-ink-100 px-3 py-2 text-left
                                  last:border-0 hover:bg-ink-50 ${
                                    s.id === value ? 'bg-ink-50' : ''}`}>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-sm font-medium">
                    {new Date(s.created_at).toLocaleString('en-US', {
                      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                  </span>
                  <span className={`rounded px-1.5 py-px text-[10px] font-medium ${
                    s.status === 'complete' ? 'bg-emerald-50 text-emerald-700'
                    : s.status === 'running' ? 'bg-blue-50 text-blue-700'
                    : 'bg-ink-100 text-ink-600'}`}>
                    {s.status}
                  </span>
                </div>
                <div className="nums mt-0.5 flex gap-3 text-xs text-ink-600">
                  <span>{s.states ?? '—'}</span>
                  <span>{fmt(s.completed)} searches</span>
                  <span>{fmt(s.vendors)} found</span>
                  <span className="text-emerald-700">{fmt(s.contactable)} contactable</span>
                </div>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

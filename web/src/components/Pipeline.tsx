import { useEffect, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { api } from '../api';
import type { BoardCount } from '../types';
import { STATUSES, STATUS_DOT, STATUS_SOFT } from '../lib/vocab';
import { fmt } from './kit';

/**
 * Where everyone stands, as one strip.
 *
 * This exists because of a layout problem and answers a real question by
 * accident, which is the good way round. Overview's left column ended at the
 * charts while the right-hand rail carried on for another two hundred pixels,
 * so the page had a hole in it — and the honest fix for a hole is content
 * that earns its place, not a taller chart or more padding.
 *
 * The question it answers: the three cards at the top say how many
 * contractors we FOUND. Nobody was saying what happened to them afterwards.
 * For a business whose mandate is a thousand addresses a month, "we found
 * 754" and "we have four meetings booked" are different claims and the second
 * one is the one an executive asks about.
 *
 * It reads left to right because the pipeline runs left to right, and the
 * order is `STATUSES`, which is also the board's column order and
 * `pipeline_stage()` in SQL. One order, three consumers.
 *
 * `declined` is dropped rather than shown. It is an exit, not a stage, and on
 * a strip that reads as a journey a terminal bucket at the end implies
 * everyone ends up there.
 */

/** The pipeline proper: everything except the exit. */
const STAGES = STATUSES.filter((s) => s.id !== 'declined');

export default function Pipeline({ onOpen }: {
  /** Clicking a stage opens the contractor list. A strip you cannot act on
   *  is a picture of a funnel rather than a way into one. */
  onOpen?: (status: string) => void;
}) {
  const [counts, setCounts] = useState<BoardCount[] | null>(null);

  useEffect(() => {
    const load = () => {
      void api<BoardCount[]>('/api/vendors/board').then(setCounts, () => {});
    };
    load();
    // Two minutes. These move when a person moves them, not on their own.
    const t = setInterval(load, 120_000);
    return () => clearInterval(t);
  }, []);

  const at = (id: string) => counts?.find((c) => c.status === id)?.n ?? 0;
  const total = STAGES.reduce((n, s) => n + at(s.id), 0);

  // Everyone who has been written to at least once. The single number worth
  // saying out loud, and it is not in any of the three cards above.
  const engaged = STAGES.filter((s) => s.id !== 'not_contacted')
    .reduce((n, s) => n + at(s.id), 0);

  return (
    <section className="card p-6">
      <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h2 className="text-[12px] font-semibold uppercase tracking-[0.05em] text-ink-500">
          Where everyone stands
        </h2>
        <p className="text-[14px] text-ink-900">
          {counts === null ? 'Counting…'
            : total === 0 ? 'Nobody in the pipeline yet'
            : <>
                <span className="nums font-semibold">{fmt(engaged)}</span> of{' '}
                <span className="nums">{fmt(total)}</span> contacted so far
              </>}
        </p>
      </header>

      {/* The proportion bar. One row, so the shape of the funnel is legible
          before any number is read — which is the point of a funnel. A stage
          with nobody in it draws nothing rather than a hairline, because a
          sliver that means zero is worse than an absence. */}
      <div className="mt-5 flex h-2.5 gap-1 overflow-hidden rounded-full">
        {total === 0 ? (
          <div className="h-full w-full rounded-full bg-ink-100" />
        ) : STAGES.map((s) => {
          const n = at(s.id);
          if (n === 0) return null;
          return (
            <div key={s.id}
                 title={`${s.label}: ${fmt(n)}`}
                 style={{ width: `${(n / total) * 100}%` }}
                 className={`h-full rounded-full transition-[width] duration-500
                             ${STATUS_DOT[s.tone]}`} />
          );
        })}
      </div>

      {/* The numbers. `min-w-0` on the cells and `truncate` on the labels so a
          long stage name cannot widen one column and squash the rest — the
          same rule the contractor table needed. */}
      <ol className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {STAGES.map((s, i) => {
          const n = at(s.id);
          const Cell = onOpen ? 'button' : 'div';
          return (
            <li key={s.id} className="min-w-0">
              <Cell
                {...(onOpen ? {
                  onClick: () => onOpen(s.id),
                  title: `${s.help} Click to see them.`,
                } : { title: s.help })}
                className={`flex w-full flex-col items-start rounded-xl px-3 py-2.5
                            text-left transition-colors duration-150 ${STATUS_SOFT[s.tone]}
                            ${onOpen ? 'hover:brightness-[0.97]' : ''}`}>
                <span className="flex w-full items-center gap-1.5">
                  <span aria-hidden
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT[s.tone]}`} />
                  <span className="truncate text-[11px] font-medium text-ink-600">
                    {s.short}
                  </span>
                  {i < STAGES.length - 1 && (
                    <ArrowRight size={11} aria-hidden
                                className="ml-auto shrink-0 text-ink-300" />
                  )}
                </span>
                <span className="nums mt-1 text-[20px] font-bold leading-none text-ink-900">
                  {counts === null ? '—' : fmt(n)}
                </span>
              </Cell>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

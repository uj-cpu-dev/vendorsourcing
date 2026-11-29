import { useCallback, useEffect, useState } from 'react';
import { Filter } from 'lucide-react';
import { api } from '../api';
import { Card, ErrorBox, Spinner, Toggle } from '../components/ui';
import { TINT_CARD, TINT_DISC } from './kit';

/**
 * The HIGH-only switch, with its cost printed next to it.
 *
 * The exec instruction was "we only want HIGH priority, less is more". On the
 * real data that means 200 contactable contractors down to 67 against a
 * target of 1,000 — so this panel shows both numbers before anyone commits,
 * and the switch is off until someone chooses.
 *
 * What it is NOT: it does not delete anything and it does not change what the
 * crawler collects. Every address published on a vendor's own website is
 * still recorded. This decides what the app SHOWS and COUNTS, which means the
 * decision is reversible with one click — and re-finding discarded
 * contractors would cost real Google money, so reversibility is worth the
 * small extra complexity of a filter over a purge.
 */

interface Mix {
  high: number; medium: number; low: number; all: number;
  kept_pct: number; would_lose: number;
}

const BAR = [
  { key: 'high',   label: 'HIGH',   tint: 'mint'  as const,
    help: 'A named person on the company’s own domain — dave@acmeplumbing.com' },
  { key: 'medium', label: 'MEDIUM', tint: 'amber' as const,
    help: 'A shared inbox on their own domain — info@acmeplumbing.com. Often the only address a small firm publishes.' },
  { key: 'low',    label: 'LOW',    tint: 'rose'  as const,
    help: 'A free provider or an address on someone else’s domain.' },
];

export default function QualityPanel({ isAdmin }: { isAdmin: boolean }) {
  const [mix, setMix] = useState<Mix | null>(null);
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      const [m, s] = await Promise.all([
        api<Mix>('/api/vendors/confidence-mix'),
        api<{ values: Record<string, number> }>('/api/settings'),
      ]);
      setMix(m);
      setOn(Number(s.values['high_confidence_only'] ?? 0) === 1);
    } catch (err) { setError(err); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function save(next: boolean) {
    setBusy(true); setError(null);
    const prev = on;
    setOn(next);                       // optimistic; the switch must feel instant
    try {
      await api('/api/settings', {
        method: 'PUT', body: { high_confidence_only: next ? 1 : 0 },
      });
    } catch (err) { setOn(prev); setError(err); }
    finally { setBusy(false); }
  }

  if (!mix || on === null) return <Card title="Address quality"><Spinner label="Loading…" /></Card>;

  const counts: Record<string, number> = {
    high: mix.high, medium: mix.medium, low: mix.low,
  };

  return (
    <Card icon={<Filter size={18} aria-hidden />} tint="rose"
          title="Address quality"
          subtitle="Which addresses the app shows and counts. Nothing is ever deleted.">
      <div className="space-y-5">

        {error != null && <ErrorBox error={error} onRetry={() => void load()} />}

        {/* The three tiers, with what each one actually is. The labels alone
            invite "high is better, keep only that", which is true of a
            quality score and false of a confidence score. */}
        <div className="grid gap-3 sm:grid-cols-3">
          {BAR.map((b) => (
            <div key={b.key} title={b.help}
                 className={`rounded-xl border px-4 py-3 ${TINT_CARD[b.tint]}`}>
              <div className="flex items-center gap-2">
                <span aria-hidden
                      className={`h-2.5 w-2.5 shrink-0 rounded-full ${TINT_DISC[b.tint]}`} />
                <span className="text-[11px] font-semibold uppercase tracking-[0.04em]
                                 text-ink-600">{b.label}</span>
              </div>
              <p className="nums mt-2 text-[22px] font-bold leading-none text-ink-900">
                {(counts[b.key] ?? 0).toLocaleString('en-US')}
              </p>
              <p className="mt-1.5 text-[11px] leading-snug text-ink-500">{b.help}</p>
            </div>
          ))}
        </div>

        {/* The trade, in one sentence, computed. */}
        <div className="rounded-xl border border-ink-200 bg-ink-50 px-4 py-3 text-[13px]">
          <p className="text-ink-900">
            HIGH only would show{' '}
            <strong className="nums">{mix.high.toLocaleString('en-US')}</strong>{' '}
            of your{' '}
            <strong className="nums">{mix.all.toLocaleString('en-US')}</strong>{' '}
            contactable contractors —{' '}
            <strong className="nums">{mix.kept_pct}%</strong>.
          </p>
          {/* Under the sentence it refreshes. At the foot of the card it read
              as the card's primary action, which it is not — the toggle is. */}
          <button onClick={() => void load()}
                  className="mt-2 text-[12px] font-medium text-brand-700 underline
                             underline-offset-2 hover:text-brand-800">
            Refresh the numbers
          </button>
          {mix.would_lose > 0 && (
            <p className="mt-2 text-ink-600">
              The other <span className="nums">{mix.would_lose.toLocaleString('en-US')}</span>{' '}
              are addresses published on the contractor’s own website — mostly
              shared inboxes like <code className="text-ink-800">info@</code>, which
              for a small firm is often the only address they publish.
              They stay in the database either way.
            </p>
          )}
        </div>

        <Toggle checked={on} onChange={(v) => { if (isAdmin) void save(v); }}
                label="Show and count HIGH-confidence addresses only"
                hint={busy ? 'Saving…'
                  : on ? 'Contractors, the CSV export and the dashboard all show HIGH only.'
                       : 'Everything published on a vendor’s own site is shown.'} />

        {!isAdmin && (
          <p className="text-xs text-ink-500">Only an admin can change this.</p>
        )}

        {on && (
          <div className="rounded-xl border border-warn-500/30 bg-warn-50 px-4 py-3
                          text-[13px] text-amber-900">
            <p className="font-medium">The monthly target is measured on this number.</p>
            <p className="mt-1">
              With HIGH only, last month’s 200 would have been 67 against a target
              of 1,000. Worth raising the target’s realism with the execs, or
              turning this back off — one click, nothing was lost.
            </p>
          </div>
        )}
      </div>
    </Card>
  );
}

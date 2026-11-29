import { useCallback, useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { api } from '../api';
import { Button, Card, Empty, ErrorBox, Pill, Spinner, fmt } from './ui';

/**
 * Data protection.
 *
 * This is a mechanism, not advice, and the panel says so in as many words.
 * What it provides: a retention period that is actually enforced by the
 * worker, a recorded lawful basis, and erasure that survives the next sweep.
 * What it does not provide: a view on whether your lawful basis is the right
 * one. That is a question for someone qualified, and pretending otherwise
 * would be worse than saying nothing.
 */

interface Privacy {
  retention_days: number;
  would_delete: number;
  oldest: string | null;
  protected_by_outreach: number;
  lawful_basis: string;
  options: string[];
  country: { code: string; name: string } | null;
  gdpr_applies: boolean;
  note: string;
  recent_requests: {
    id: string; kind: string; subject: string;
    requested_at: string; completed_at: string | null;
    outcome: string | null; vendors_affected: number | null;
  }[];
}

export default function PrivacyPanel({ isAdmin }: { isAdmin: boolean }) {
  const [p, setP] = useState<Privacy | null>(null);
  const [days, setDays] = useState(730);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<Privacy>('/api/privacy');
      setP(r); setDays(r.retention_days);
    } catch (err) { setError(err); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function run(what: string, fn: () => Promise<string>) {
    setBusy(what); setError(null); setDone(null);
    try { setDone(await fn()); await load(); }
    catch (err) { setError(err); }
    finally { setBusy(null); }
  }

  if (!p) return <Spinner label="Loading…" />;

  return (
    <Card icon={<ShieldCheck size={18} aria-hidden />} tint="amber"
          title="Data protection"
          subtitle="Retention, lawful basis, and erasure requests.">
      <div className="space-y-5">
        <div className={`rounded-lg border px-4 py-3 text-sm ${
          p.gdpr_applies ? 'border-amber-200 bg-amber-50 text-amber-900'
                         : 'border-ink-200 bg-ink-50 text-ink-700'}`}>
          <div className="flex items-start gap-2">
            {p.gdpr_applies && <Pill tone="warn">GDPR applies</Pill>}
            <p className="flex-1">{p.note}</p>
          </div>
        </div>

        {/* ------------------------------------------------------ retention */}
        <div>
          <h3 className="text-sm font-semibold">Keep addresses for</h3>
          <div className="mt-2 flex flex-col items-start gap-2">
            <div className="flex items-center gap-2">
            <input type="number" min={0} max={3650} value={days}
                   onChange={(e) => setDays(Number(e.target.value))}
                   className="nums w-24 rounded-md border border-ink-200 px-2.5 py-1.5
                              text-sm focus:border-brand-400 focus:outline-none" />
            <span className="text-sm text-ink-600">days</span>
            </div>
            <Button variant="secondary"
                    disabled={!isAdmin || busy !== null || days === p.retention_days}
                    disabledReason={
                      !isAdmin ? 'Admin-only.'
                      : days === p.retention_days ? 'No change to save.'
                      : undefined}
                    onClick={() => run('days', async () => {
                      await api('/api/settings', {
                        method: 'PUT', body: { retention_days: days },
                      });
                      return `Retention set to ${days === 0 ? 'forever' : `${days} days`}.`;
                    })}>
              {busy === 'days' ? <Spinner label="Saving…" /> : 'Save'}
            </Button>
          </div>

          <p className="mt-2 text-xs text-ink-600">
            {days === 0
              ? 'Nothing is ever deleted automatically. Legitimate for a US-only '
                + 'account; a problem the moment you hold a UK or EU address.'
              : `The worker deletes addresses older than this every day. `
                + `Contractors you have actually emailed are kept — a live `
                + `business relationship is a different lawful basis.`}
          </p>

          <div className="nums mt-3 flex flex-wrap gap-x-6 gap-y-1 text-sm">
            <span>
              <strong className={p.would_delete > 0 ? 'text-amber-700' : ''}>
                {fmt(p.would_delete)}
              </strong>
              <span className="text-ink-600"> would be deleted now</span>
            </span>
            <span>
              <strong className="text-emerald-700">{fmt(p.protected_by_outreach)}</strong>
              <span className="text-ink-600"> protected by outreach</span>
            </span>
            {p.oldest && (
              <span className="text-ink-600">
                oldest: {new Date(p.oldest).toLocaleDateString('en-GB')}
              </span>
            )}
            {p.would_delete > 0 && isAdmin && (
              <button
                onClick={() => run('retention', async () => {
                  const r = await api<{ deleted: number }>(
                    '/api/privacy/retention/run', { method: 'POST', body: {} });
                  return `${r.deleted} addresses deleted.`;
                })}
                className="text-ink-900 underline hover:text-ink-600">
                {busy === 'retention' ? 'Running…' : 'Run now'}
              </button>
            )}
          </div>
        </div>

        {/* --------------------------------------------------- lawful basis */}
        <div>
          <h3 className="text-sm font-semibold">Lawful basis</h3>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {p.options.map((o) => (
              <button key={o} disabled={!isAdmin || busy !== null}
                onClick={() => run('basis', async () => {
                  await api('/api/privacy/basis', {
                    method: 'PUT', body: { lawful_basis: o },
                  });
                  return `Lawful basis recorded as "${o}".`;
                })}
                className={`rounded-md border px-3 py-1.5 text-sm transition
                            disabled:opacity-50 ${
                  p.lawful_basis === o
                    ? 'border-brand-500 bg-brand-50 text-brand-700'
                    : 'border-ink-200 bg-white hover:border-brand-200'}`}>
                {o}
              </button>
            ))}
          </div>
          {p.lawful_basis === 'not set' && (
            <p className="mt-2 text-xs text-amber-700">
              Not set. Under GDPR you need one before processing personal data —
              for B2B contact sourcing it is usually legitimate interest, but
              that is a judgement for whoever owns compliance here, not for
              this tool.
            </p>
          )}
        </div>

        {/* -------------------------------------------------------- erasure */}
        <div>
          <h3 className="text-sm font-semibold">Erasure request</h3>
          <p className="mt-1 text-xs text-ink-600">
            Deletes every address we hold for that person and marks the
            contractor do-not-collect, so a future search will not pick them up
            again. The company name and rating stay — those are not personal
            data.
          </p>
          <div className="mt-2 flex flex-col items-start gap-2">
            <input type="email" value={email} placeholder="name@company.com"
                   onChange={(e) => setEmail(e.target.value)}
                   className="w-64 rounded-md border border-ink-200 px-2.5 py-1.5
                              text-sm focus:border-brand-400 focus:outline-none" />
            <Button variant="danger"
                    disabled={!isAdmin || busy !== null || !email.includes('@')}
                    disabledReason={
                      !isAdmin ? 'Admin-only.'
                      : !email.includes('@') ? 'Enter the address to erase.'
                      : undefined}
                    onClick={() => run('erase', async () => {
                      const r = await api<{ erased: number; note: string }>(
                        '/api/privacy/erase', { method: 'POST', body: { email } });
                      setEmail('');
                      return r.note;
                    })}>
              {busy === 'erase' ? <Spinner label="Erasing…" /> : 'Erase'}
            </Button>
          </div>
        </div>

        {error != null && <ErrorBox error={error} />}
        {done && (
          <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2
                        text-sm text-emerald-900">{done}</p>
        )}

        {/* The audit trail. A request you cannot prove you honoured is a
            request you did not honour. */}
        <details className="text-sm">
          <summary className="cursor-pointer text-ink-600 hover:text-ink-900">
            Request history ({p.recent_requests.length})
          </summary>
          <div className="mt-2 border-l-2 border-ink-100 pl-4">
            {p.recent_requests.length === 0 ? (
              <Empty>No requests recorded.</Empty>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="uppercase tracking-wide text-ink-400">
                  <tr><th className="pb-1">When</th><th>Type</th>
                      <th>Subject</th><th>Outcome</th></tr>
                </thead>
                <tbody className="nums">
                  {p.recent_requests.map((r) => (
                    <tr key={r.id} className="border-t border-ink-100">
                      <td className="py-1">
                        {new Date(r.requested_at).toLocaleDateString('en-GB')}
                      </td>
                      <td>{r.kind}</td>
                      <td className="max-w-[14rem] truncate">{r.subject}</td>
                      <td className="text-ink-600">{r.outcome ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </details>
      </div>
    </Card>
  );
}

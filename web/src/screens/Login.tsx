import { useState } from 'react';
import { login } from '../api';
import { Button, ErrorBox, Spinner } from '../components/ui';

export default function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await login(email.trim(), password); }
    catch (err) { setError(err); setPassword(''); }
    finally { setBusy(false); }
  }

  return (
    <div className="flex h-full items-center justify-center overflow-y-auto px-4 py-8">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4">
        <div className="text-center">
          <h1 className="text-xl font-semibold">Vendor Sourcing</h1>
          <p className="mt-1 text-sm text-ink-600">MiniMax Properties</p>
        </div>

        <div className="space-y-3 rounded-lg border border-ink-200 bg-white p-5 shadow-sm">
          <label className="block">
            <span className="text-sm font-medium text-ink-800">Email</span>
            <input
              type="email" value={email} onChange={(e) => setEmail(e.target.value)}
              required autoComplete="username" autoFocus
              className="mt-1 w-full rounded-md border border-ink-200 px-3 py-2 text-sm
                         focus:border-ink-400 focus:outline-none focus:ring-1 focus:ring-ink-400"
            />
          </label>

          <label className="block">
            <span className="text-sm font-medium text-ink-800">Password</span>
            <input
              type="password" value={password} onChange={(e) => setPassword(e.target.value)}
              required autoComplete="current-password"
              className="mt-1 w-full rounded-md border border-ink-200 px-3 py-2 text-sm
                         focus:border-ink-400 focus:outline-none focus:ring-1 focus:ring-ink-400"
            />
          </label>

          {error != null && <ErrorBox error={error} />}

          <Button type="submit" disabled={busy || !email || !password}>
            {busy ? <Spinner label="Signing in…" /> : 'Sign in'}
          </Button>
        </div>

        <p className="text-center text-xs text-ink-400">
          Internal tool. There is no self-service reset — ask an admin to run
          <code className="mx-1 rounded bg-ink-100 px-1 py-0.5">create-admin</code>.
        </p>
      </form>
    </div>
  );
}

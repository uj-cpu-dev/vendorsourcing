/**
 * The only place the app talks to the server.
 *
 * Two rules the rest of the code depends on:
 *
 *   1. The ACCESS token lives in memory only. A token in localStorage is
 *      readable by any script on the page, and this app renders vendor
 *      websites' domains — untrusted strings — into the DOM.
 *   2. The REFRESH token is in localStorage, because it has to survive a
 *      reload, and it ROTATES on every use (the server revokes the old one).
 *      A stolen refresh token is therefore single-use and detectable.
 */

export interface User {
  id: string; org_id: string; role: 'admin' | 'rep';
  states: string[]; full_name: string | null;
}

const REFRESH_KEY = 'vs.refresh';

let accessToken: string | null = null;
let currentUser: User | null = null;
/** In-flight refresh, shared so ten parallel 401s cause ONE refresh call. */
let refreshing: Promise<boolean> | null = null;

const onAuthChange = new Set<(u: User | null) => void>();
export function subscribeAuth(fn: (u: User | null) => void) {
  onAuthChange.add(fn);
  return () => { onAuthChange.delete(fn); };
}
function setUser(u: User | null) {
  currentUser = u;
  for (const fn of onAuthChange) fn(u);
}

export const getUser = () => currentUser;
export const getAccessToken = () => accessToken;

function storeRefresh(t: string | null) {
  try {
    if (t) localStorage.setItem(REFRESH_KEY, t);
    else localStorage.removeItem(REFRESH_KEY);
  } catch {
    // Private browsing or a locked-down profile. The session still works for
    // as long as the tab is open; it just will not survive a reload.
  }
}
function readRefresh(): string | null {
  try { return localStorage.getItem(REFRESH_KEY); } catch { return null; }
}

/** The server's error envelope: { error: { code, message, details? } } */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) { super(message); this.name = 'ApiError'; }
}

async function toError(res: Response): Promise<ApiError> {
  let code = 'internal';
  let message = `Request failed (${res.status})`;
  let details: unknown;
  try {
    const body = await res.json() as { error?: { code: string; message: string; details?: unknown } };
    if (body?.error) ({ code, message, details } = body.error);
  } catch {
    // A non-JSON body means something in front of the API answered — Caddy,
    // a proxy, a captive portal. Say so rather than showing "undefined".
    message = res.status === 502
      ? 'The API is not responding. It may be restarting.'
      : message;
  }
  return new ApiError(res.status, code, message, details);
}

async function doRefresh(): Promise<boolean> {
  const token = readRefresh();
  if (!token) return false;

  const res = await fetch('/api/auth/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refresh_token: token }),
  });

  if (!res.ok) {
    // Expired, revoked, or already used. Either way this session is over.
    accessToken = null;
    storeRefresh(null);
    setUser(null);
    return false;
  }

  const body = await res.json() as
    { access_token: string; refresh_token: string; user: User };
  accessToken = body.access_token;
  storeRefresh(body.refresh_token);
  setUser(body.user);
  return true;
}

/**
 * Refresh at most once at a time. Without this, a screen that fires four
 * requests on mount would send four refresh calls; rotation means three of
 * them present an already-used token and revoke the session we just renewed.
 */
function refreshOnce(): Promise<boolean> {
  refreshing ??= doRefresh().finally(() => { refreshing = null; });
  return refreshing;
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  /** Set internally to stop a refreshed request from recursing forever. */
  retried?: boolean;
}

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(path, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: opts.signal,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiError(0, 'network', 'Could not reach the server. Check your connection.');
  }

  if (res.status === 401 && !opts.retried) {
    if (await refreshOnce()) return api<T>(path, { ...opts, retried: true });
    throw new ApiError(401, 'unauthorized', 'Your session has expired. Please sign in again.');
  }

  if (!res.ok) throw await toError(res);
  if (res.status === 204) return undefined as T;
  return await res.json() as T;
}

// --------------------------------------------------------------------- auth
export async function login(email: string, password: string): Promise<User> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw await toError(res);

  const body = await res.json() as
    { access_token: string; refresh_token: string; user: User };
  accessToken = body.access_token;
  storeRefresh(body.refresh_token);
  setUser(body.user);
  return body.user;
}

export async function logout(): Promise<void> {
  const token = readRefresh();
  accessToken = null;
  storeRefresh(null);
  setUser(null);
  if (token) {
    // Best effort: the local session is already gone either way.
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: token }),
    }).catch(() => {});
  }
}

/** Called once at startup to turn a stored refresh token into a session. */
export async function restoreSession(): Promise<User | null> {
  if (!readRefresh()) return null;
  await refreshOnce();
  return currentUser;
}

// ------------------------------------------------------------------ helpers
export function qs(params: Record<string, string | number | boolean | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

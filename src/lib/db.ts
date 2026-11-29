import pg from 'pg';
import { env } from './env.js';

/**
 * Two pools, deliberately.
 *
 *   appPool   connects as `app`. RLS applies. Cannot INSERT vendor_emails —
 *             the no-guessed-addresses rule is a grant, not a convention.
 *   ownerPool connects as the owner. Bypasses RLS. Worker only.
 *
 * Every API request goes through withUser(). Nothing else may touch appPool.
 */
export const appPool = new pg.Pool({
  connectionString: env.APP_DATABASE_URL,
  max: env.PG_POOL_MAX,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  application_name: 'vs-api',
});

export const ownerPool = new pg.Pool({
  connectionString: env.OWNER_DATABASE_URL ?? env.DATABASE_URL,
  max: env.PG_POOL_MAX,
  application_name: 'vs-worker',
});

for (const [name, pool] of [['app', appPool], ['owner', ownerPool]] as const) {
  pool.on('error', (err) => {
    // An idle client erroring must not take the process down.
    console.error({ pool: name, err: err.message }, 'idle client error');
  });
}

/**
 * Optional belt-and-braces: run app-pool transactions as a named role.
 * Production connects genuinely as `app`, so this is normally unset — but it
 * means an operator who has to connect as a superuser still gets RLS applied,
 * and it is how the test harness makes PGlite enforce policies.
 *
 * SET LOCAL, inside the transaction — never SET on connect. A session-level
 * role survives release back to the pool exactly like a session-level GUC
 * does, and on a multiplexed backend it can leak into other connections
 * entirely. Same reasoning as app.user_id: if it is not transaction-scoped,
 * it is a leak waiting for the right interleaving.
 */
const APP_ROLE_SQL = env.APP_DB_ROLE
  ? `set local role ${pg.escapeIdentifier(env.APP_DB_ROLE)}`
  : null;

export class TenantLeakError extends Error {
  constructor(found: string) {
    super(`app.user_id was already set to ${found} on a pooled connection`);
    this.name = 'TenantLeakError';
  }
}

/**
 * Run fn inside a transaction scoped to one user.
 *
 * Three things make this safe, and all three matter:
 *
 *  1. set_config(..., true) is TRANSACTION-local, so it is discarded on both
 *     COMMIT and ROLLBACK. A session-level SET would survive release back to
 *     the pool and be inherited by the next request — the classic RLS-with-
 *     pooling cross-tenant leak.
 *  2. We assert the setting is empty on entry. If anything ever sets it
 *     session-level, we fail loudly on the next request instead of silently
 *     serving another tenant's rows.
 *  3. SET LOCAL cannot be parameterised, so set_config() is used instead —
 *     which also means the user id is bound, never interpolated.
 */
export async function withUser<T>(
  userId: string,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await appPool.connect();
  let poisoned = false;
  try {
    const pre = await client.query<{ v: string | null }>(
      `select current_setting('app.user_id', true) as v`,
    );
    const existing = pre.rows[0]?.v;
    if (existing) {
      // Quarantine, don't just complain. Releasing this connection back to the
      // pool would hand the same poisoned session to the next request, and the
      // guard would trip forever instead of once.
      poisoned = true;
      throw new TenantLeakError(existing);
    }

    await client.query('begin');
    try {
      if (APP_ROLE_SQL) await client.query(APP_ROLE_SQL);
      await client.query('select set_config($1, $2, true)', ['app.user_id', userId]);
      const out = await fn(client);
      await client.query('commit');
      return out;
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    }
  } finally {
    // release(true) destroys the connection instead of returning it.
    client.release(poisoned);
  }
}

/** Unauthenticated queries (login). RLS still applies; there is just no user. */
export async function withAnon<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await appPool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

/** Worker path. Bypasses RLS, so every query must scope org_id explicitly. */
export async function withOwner<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await ownerPool.connect();
  try {
    // Defensive: guarantees the worker runs as its own role even if something
    // upstream left a SET ROLE behind. A no-op in normal operation.
    await client.query('reset role');
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function closePools(): Promise<void> {
  await Promise.allSettled([appPool.end(), ownerPool.end()]);
}

/**
 * Spins a real PostgreSQL over the wire protocol (PGlite + socket server),
 * applies every migration, seeds two orgs and three users, and hands back a
 * live Fastify app.
 *
 * The point of the socket server rather than PGlite's in-process API is that
 * the code under test is the PRODUCTION code path: node-postgres, a real
 * connection pool, real transactions, real RLS. No adapters, no mocks.
 */
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// PGlite's socket server accepts ONE connection at a time, so the app pool
// and the owner pool each need their own server. Both are backed by the same
// in-process database, so they see identical state.
let port = 5500 + Math.floor(Math.random() * 400);

export async function startHarness() {
  const db = await PGlite.create({ extensions: { citext } });
  const appServer   = new PGLiteSocketServer({ db, port,     host: '127.0.0.1' });
  const ownerServer = new PGLiteSocketServer({ db, port: port + 1, host: '127.0.0.1' });
  await appServer.start();
  await ownerServer.start();

  for (const f of readdirSync(join(ROOT, 'db/migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try {
      await db.exec(readFileSync(join(ROOT, 'db/migrations', f), 'utf8'));
    } catch (e) {
      throw new Error(`migration ${f} failed: ${e.message}`);
    }
  }

  // PGlite has no authentication, so connecting "as app" would still be
  // superuser and RLS would be bypassed — making the isolation tests
  // meaningless. APP_DB_ROLE forces SET ROLE on every app-pool connection.
  process.env.NODE_ENV = 'test';
  process.env.APP_DATABASE_URL   = `postgres://postgres@127.0.0.1:${port}/postgres`;
  process.env.DATABASE_URL       = `postgres://postgres@127.0.0.1:${port + 1}/postgres`;
  process.env.OWNER_DATABASE_URL = `postgres://postgres@127.0.0.1:${port + 1}/postgres`;
  process.env.PG_POOL_MAX = '1';
  process.env.APP_DB_ROLE = 'app';
  process.env.JWT_SECRET = 'test-secret-that-is-definitely-long-enough-32+';
  process.env.JWT_TTL = '1h';
  // Must be set BEFORE dist/api/index.js is imported: env.ts parses
  // process.env once at module load and never re-reads it.
  process.env.GOOGLE_PLACES_API_KEY ??= 'test-key';
  process.env.PORT = '0';

  const seed = await db.exec(`
    insert into organisations (id, name) values
      ('11111111-1111-1111-1111-111111111111','Acme Property'),
      ('99999999-9999-9999-9999-999999999999','Rival Realty');

    insert into users (id, org_id, email, password_hash, role, state_codes, full_name) values
      ('22222222-2222-2222-2222-222222222222','11111111-1111-1111-1111-111111111111',
       'admin@acme.test','PLACEHOLDER','admin','{}','Acme Admin'),
      ('33333333-3333-3333-3333-333333333333','11111111-1111-1111-1111-111111111111',
       'tx@acme.test','PLACEHOLDER','rep','{TX}','TX Rep'),
      ('44444444-4444-4444-4444-444444444444','99999999-9999-9999-9999-999999999999',
       'boss@rival.test','PLACEHOLDER','admin','{}','Rival Admin');

    insert into vendors (org_id, google_place_id, name, state, domain, rating, reviews) values
      ('11111111-1111-1111-1111-111111111111','p-tx-1','Acme TX Plumbing','TX','acmetx.com',4.8,120),
      ('11111111-1111-1111-1111-111111111111','p-va-1','Acme VA Plumbing','VA','acmeva.com',4.6,90),
      ('99999999-9999-9999-9999-999999999999','p-riv-1','Rival TX Plumbing','TX','rivaltx.com',4.9,200);
  `);
  if (seed?.some?.((r) => r.error)) throw new Error('seed failed');

  const { build } = await import('../dist/api/index.js');
  const app = await build();
  await app.ready();

  const { hashPassword } = await import('../dist/lib/password.js');
  const hash = await hashPassword('correct-horse-battery');
  await db.exec(`update users set password_hash = '${hash}'
                  where email in ('admin@acme.test','tx@acme.test','boss@rival.test')`);

  return {
    app, db,
    async stop() {
      const { closePools } = await import('../dist/lib/db.js');
      await app.close(); await closePools();
      await appServer.stop(); await ownerServer.stop(); await db.close();
    },
    async login(email, password = 'correct-horse-battery') {
      const r = await app.inject({
        method: 'POST', url: '/api/auth/login',
        payload: { email, password },
      });
      return { status: r.statusCode, body: r.json() };
    },
  };
}

export const USERS = {
  admin: 'admin@acme.test',
  txRep: 'tx@acme.test',
  rival: 'boss@rival.test',
};

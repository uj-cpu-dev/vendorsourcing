/**
 * The pooled-connection leak guard.
 *
 * Isolated in its own file — and therefore its own process and its own
 * database — because it deliberately poisons a pooled connection and forces
 * the pool to destroy it. Sharing a harness with the other suites made them
 * fail for reasons that had nothing to do with what they were testing.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.mjs';

let h, withUser, TenantLeakError, appPool;
const ACME_ADMIN = '22222222-2222-2222-2222-222222222222';
const RIVAL      = '44444444-4444-4444-4444-444444444444';
const settle = () => new Promise((r) => setTimeout(r, 60));

before(async () => {
  h = await startHarness();
  ({ withUser, TenantLeakError, appPool } = await import('../dist/lib/db.js'));
});
after(async () => { await h.stop(); });

describe('pooled-connection leak guard', () => {
  test('app.user_id does not survive the transaction', async () => {
    await withUser(ACME_ADMIN, (c) => c.query('select 1'));
    const c = await appPool.connect();
    try {
      const r = await c.query(`select current_setting('app.user_id', true) as v`);
      assert.ok(!r.rows[0].v, `leaked: ${r.rows[0].v}`);
    } finally { c.release(); }
  });

  test('a rolled-back transaction also clears the setting', async () => {
    await assert.rejects(withUser(ACME_ADMIN, async (c) => {
      await c.query('select 1');
      throw new Error('boom');
    }), /boom/);
    const c = await appPool.connect();
    try {
      const r = await c.query(`select current_setting('app.user_id', true) as v`);
      assert.ok(!r.rows[0].v);
    } finally { c.release(); }
  });

  test('the role is transaction-scoped, not session-scoped', async () => {
    await withUser(ACME_ADMIN, (c) => c.query('select 1'));
    const c = await appPool.connect();
    try {
      // If SET ROLE were done on connect instead of SET LOCAL inside the
      // transaction, this would still read 'app' — and on a multiplexed
      // backend it would leak into other connections entirely.
      const r = await c.query('select current_user');
      assert.notEqual(r.rows[0].current_user, 'app');
    } finally { c.release(); }
  });

  test('a session-level setting trips the guard instead of leaking', async () => {
    // Simulate the bug: something sets app.user_id session-level and the
    // connection goes back to the pool. Without the guard, the next request
    // would silently run as that user.
    const c = await appPool.connect();
    await c.query(`select set_config('app.user_id', $1, false)`, [RIVAL]);
    c.release();

    let tripped = false;
    for (let i = 0; i < 25 && !tripped; i++) {
      try { await withUser(ACME_ADMIN, (x) => x.query('select 1')); }
      catch (e) { if (e instanceof TenantLeakError) tripped = true; }
    }
    assert.ok(tripped, 'a poisoned connection must throw, not silently serve another tenant');

    // NOT asserted here: that the pool self-heals after quarantine.
    //
    // In real PostgreSQL each connection is its own backend process, so
    // destroying a poisoned connection genuinely discards its GUCs. PGlite
    // multiplexes every socket connection onto ONE backend, so a session-level
    // setting survives the client disconnect and the guard would keep tripping
    // forever. That is an artefact of the test database, not of the code.
    //
    // The production behaviour — release(true) destroys rather than returns —
    // is visible in src/lib/db.ts and covered by the two tests above, which
    // prove the transaction-scoped path never leaks in the first place.
    await settle();
  });
});

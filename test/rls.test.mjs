/**
 * The Day 2 gate: two users in different states provably cannot see each
 * other's rows — tested at the database, through the production pool, not
 * asserted in prose.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, USERS } from './harness.mjs';

let h, withUser, withOwner, TenantLeakError, appPool;
const ACME_ADMIN = '22222222-2222-2222-2222-222222222222';
const TX_REP     = '33333333-3333-3333-3333-333333333333';
const RIVAL      = '44444444-4444-4444-4444-444444444444';

before(async () => {
  h = await startHarness();
  ({ withUser, withOwner, TenantLeakError, appPool } = await import('../dist/lib/db.js'));
});
after(async () => { await h.stop(); });

const names = (r) => r.rows.map((x) => x.name).sort();

describe('organisation isolation', () => {
  test('an admin sees only their own org', async () => {
    const r = await withUser(ACME_ADMIN, (c) => c.query('select name from vendors'));
    assert.deepEqual(names(r), ['Acme TX Plumbing', 'Acme VA Plumbing']);
  });

  test("the rival org's admin sees only theirs", async () => {
    const r = await withUser(RIVAL, (c) => c.query('select name from vendors'));
    assert.deepEqual(names(r), ['Rival TX Plumbing']);
  });

  test('a targeted read of another org returns zero rows, not an error', async () => {
    const r = await withUser(ACME_ADMIN, (c) =>
      c.query(`select name from vendors where google_place_id = 'p-riv-1'`));
    assert.equal(r.rowCount, 0);
  });

  test('you cannot write a row into another org', async () => {
    await assert.rejects(
      withUser(ACME_ADMIN, (c) => c.query(
        `insert into vendors (org_id, google_place_id, name)
         values ('99999999-9999-9999-9999-999999999999','sneaky','Injected')`)),
      /row-level security|violates/i);
  });
});

describe('rep state scoping', () => {
  test('a TX rep sees only TX vendors within their org', async () => {
    const r = await withUser(TX_REP, (c) => c.query('select name, state from vendors'));
    assert.deepEqual(names(r), ['Acme TX Plumbing']);
  });

  test('a rep cannot reach a VA vendor by id', async () => {
    const r = await withUser(TX_REP, (c) =>
      c.query(`select name from vendors where google_place_id = 'p-va-1'`));
    assert.equal(r.rowCount, 0);
  });

  test('an admin in the same org sees both states', async () => {
    const r = await withUser(ACME_ADMIN, (c) => c.query('select name from vendors'));
    assert.equal(r.rowCount, 2);
  });

  test('widening the rep scope takes effect immediately', async () => {
    await withOwner((c) =>
      c.query(`update users set state_codes = '{TX,VA}' where id = $1`, [TX_REP]));
    const r = await withUser(TX_REP, (c) => c.query('select name from vendors'));
    assert.equal(r.rowCount, 2);
    await withOwner((c) =>
      c.query(`update users set state_codes = '{TX}' where id = $1`, [TX_REP]));
  });
});

describe('the no-guessed-addresses rule is a grant, not a convention', () => {
  test('the app role cannot INSERT vendor_emails at all', async () => {
    await assert.rejects(
      withUser(ACME_ADMIN, async (c) => {
        const v = await c.query(`select id from vendors where google_place_id='p-tx-1'`);
        return c.query(
          `insert into vendor_emails (vendor_id, address, source_url, kind, confidence)
           values ($1,'invented@acmetx.com','https://made.up','role','MEDIUM')`,
          [v.rows[0].id]);
      }),
      // Two independent locks: the grant was revoked in 011, and there is no
      // RLS INSERT policy. Either message means the rule held.
      /permission denied|row-level security/i,
      'a user must not be able to add an address by hand');
  });

  test('the worker can, and the user can then delete it', async () => {
    const vid = (await withOwner((c) =>
      c.query(`select id from vendors where google_place_id='p-tx-1'`))).rows[0].id;
    await withOwner((c) => c.query(
      `insert into vendor_emails (vendor_id, address, source_url, kind, confidence, mx_valid, rank_score)
       values ($1,'info@acmetx.com','https://acmetx.com/contact','role','MEDIUM',true,
               email_rank('role','MEDIUM'))`, [vid]));

    const seen = await withUser(ACME_ADMIN, (c) =>
      c.query('select address, rank_score from vendor_emails'));
    assert.equal(seen.rows[0].address, 'info@acmetx.com');
    assert.equal(seen.rows[0].rank_score, 90, 'MEDIUM on own domain ranks 90');

    const del = await withUser(ACME_ADMIN, (c) =>
      c.query(`delete from vendor_emails where address = 'info@acmetx.com'`));
    assert.equal(del.rowCount, 1);
  });
});


describe('sessions', () => {
  test('a user cannot see another user\'s sessions', async () => {
    await h.login(USERS.admin);
    await h.login(USERS.rival);
    const mine = await withUser(ACME_ADMIN, (c) => c.query('select user_id from sessions'));
    assert.ok(mine.rows.every((r) => r.user_id === ACME_ADMIN));
    const theirs = await withUser(RIVAL, (c) => c.query('select user_id from sessions'));
    assert.ok(theirs.rows.every((r) => r.user_id === RIVAL));
  });
});


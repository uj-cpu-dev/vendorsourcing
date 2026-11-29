import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, USERS } from './harness.mjs';

let h;
before(async () => { h = await startHarness(); });
after(async () => { await h.stop(); });

const auth = (t) => ({ authorization: `Bearer ${t}` });

describe('login', () => {
  test('valid credentials return tokens and profile', async () => {
    const { status, body } = await h.login(USERS.admin);
    assert.equal(status, 200);
    assert.ok(body.access_token && body.refresh_token);
    assert.equal(body.user.role, 'admin');
    assert.deepEqual(body.user.states, []);
  });

  test('wrong password is rejected', async () => {
    const { status, body } = await h.login(USERS.admin, 'wrong');
    assert.equal(status, 401);
    assert.equal(body.error.code, 'unauthorized');
  });

  test('unknown account gives the SAME message as a wrong password', async () => {
    const a = await h.login('nobody@nowhere.test', 'wrong');
    const b = await h.login(USERS.admin, 'wrong');
    assert.equal(a.status, b.status);
    // Differing messages turn login into an account-enumeration oracle.
    assert.equal(a.body.error.message, b.body.error.message);
  });

  test('PLACEHOLDER hash cannot be used to log in', async () => {
    await h.db.exec(`insert into users (org_id,email,password_hash,role)
      values ('11111111-1111-1111-1111-111111111111','seeded@acme.test','PLACEHOLDER','rep')`);
    const r = await h.login('seeded@acme.test', 'PLACEHOLDER');
    assert.equal(r.status, 401);
  });

  test('disabled account is refused even with the right password', async () => {
    await h.db.exec(`update users set active=false where email='boss@rival.test'`);
    const r = await h.login(USERS.rival);
    assert.equal(r.status, 401);
    assert.match(r.body.error.message, /disabled/i);
    await h.db.exec(`update users set active=true where email='boss@rival.test'`);
  });
});

describe('tokens', () => {
  test('/me requires a token', async () => {
    const r = await h.app.inject({ method: 'GET', url: '/api/auth/me' });
    assert.equal(r.statusCode, 401);
  });

  test('a tampered signature is rejected', async () => {
    const { body } = await h.login(USERS.admin);
    const bad = body.access_token.slice(0, -4) + 'AAAA';
    const r = await h.app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(bad) });
    assert.equal(r.statusCode, 401);
  });

  test('a token signed with the wrong key is rejected', async () => {
    const { SignJWT } = await import('jose');
    const forged = await new SignJWT({ org: 'x', role: 'admin', states: [] })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('22222222-2222-2222-2222-222222222222')
      .setIssuer('vendorsourcing').setAudience('vendorsourcing-api')
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode('a-different-secret-of-sufficient-length'));
    const r = await h.app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(forged) });
    assert.equal(r.statusCode, 401);
  });

  test('the alg=none attack is rejected', async () => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const pay = Buffer.from(JSON.stringify({
      sub: '22222222-2222-2222-2222-222222222222', org: 'x', role: 'admin',
      iss: 'vendorsourcing', aud: 'vendorsourcing-api', exp: Date.now() / 1000 + 3600,
    })).toString('base64url');
    const r = await h.app.inject({
      method: 'GET', url: '/api/auth/me', headers: auth(`${hdr}.${pay}.`) });
    assert.equal(r.statusCode, 401);
  });

  test('refresh rotates: the old token stops working', async () => {
    const { body } = await h.login(USERS.admin);
    const first = await h.app.inject({
      method: 'POST', url: '/api/auth/refresh', payload: { refresh_token: body.refresh_token } });
    assert.equal(first.statusCode, 200);

    const replay = await h.app.inject({
      method: 'POST', url: '/api/auth/refresh', payload: { refresh_token: body.refresh_token } });
    assert.equal(replay.statusCode, 401, 'a used refresh token must not work twice');
  });

  test('logout revokes the presented refresh token', async () => {
    const { body } = await h.login(USERS.admin);
    const out = await h.app.inject({
      method: 'POST', url: '/api/auth/logout',
      headers: auth(body.access_token), payload: { refresh_token: body.refresh_token } });
    assert.equal(out.statusCode, 204);
    const after = await h.app.inject({
      method: 'POST', url: '/api/auth/refresh', payload: { refresh_token: body.refresh_token } });
    assert.equal(after.statusCode, 401);
  });
});

describe('password change', () => {
  test('rejects a weak new password and revokes sessions on success', async () => {
    const { body } = await h.login(USERS.txRep);

    const weak = await h.app.inject({
      method: 'POST', url: '/api/auth/password', headers: auth(body.access_token),
      payload: { current_password: 'correct-horse-battery', new_password: 'password123' } });
    assert.equal(weak.statusCode, 400);

    const wrong = await h.app.inject({
      method: 'POST', url: '/api/auth/password', headers: auth(body.access_token),
      payload: { current_password: 'nope', new_password: 'a-perfectly-fine-new-one' } });
    assert.equal(wrong.statusCode, 401);

    const ok = await h.app.inject({
      method: 'POST', url: '/api/auth/password', headers: auth(body.access_token),
      payload: { current_password: 'correct-horse-battery', new_password: 'a-perfectly-fine-new-one' } });
    assert.equal(ok.statusCode, 204);

    const stale = await h.app.inject({
      method: 'POST', url: '/api/auth/refresh', payload: { refresh_token: body.refresh_token } });
    assert.equal(stale.statusCode, 401, 'changing a password must kill existing sessions');

    assert.equal((await h.login(USERS.txRep, 'a-perfectly-fine-new-one')).status, 200);
    assert.equal((await h.login(USERS.txRep, 'correct-horse-battery')).status, 401);
  });
});

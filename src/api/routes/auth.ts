import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withAnon, withUser } from '../../lib/db.js';
import { signAccessToken } from '../../lib/jwt.js';
import {
  verifyPassword, hashPassword, newRefreshToken, hashToken, checkPasswordStrength,
} from '../../lib/password.js';
import { unauthorized, badRequest } from '../../lib/errors.js';
import { env } from '../../lib/env.js';

const loginBody = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

interface AuthRow {
  id: string; org_id: string; password_hash: string;
  role: 'admin' | 'rep'; state_codes: string[]; active: boolean; full_name: string | null;
}

export default async function authRoutes(app: FastifyInstance) {
  async function issue(user: AuthRow, req: { headers: Record<string, unknown>; ip: string }) {
    const access = await signAccessToken({
      sub: user.id, org: user.org_id, role: user.role, states: user.state_codes ?? [],
    });
    const refresh = newRefreshToken();
    const expires = new Date(Date.now() + env.REFRESH_TTL_DAYS * 86_400_000);

    await withUser(user.id, (c) =>
      c.query(
        `insert into sessions (user_id, token_hash, user_agent, ip, expires_at)
         values ($1,$2,$3,$4,$5)`,
        [user.id, hashToken(refresh), String(req.headers['user-agent'] ?? '').slice(0, 400),
         req.ip, expires],
      ));

    return {
      access_token: access,
      refresh_token: refresh,
      expires_in: env.JWT_TTL,
      user: {
        id: user.id, org_id: user.org_id, role: user.role,
        states: user.state_codes ?? [], full_name: user.full_name,
      },
    };
  }

  app.post('/api/auth/login', async (req, reply) => {
    const body = loginBody.safeParse(req.body);
    if (!body.success) throw badRequest('Email and password are required');

    const { rows } = await withAnon((c) =>
      c.query<AuthRow>('select * from auth_lookup($1)', [body.data.email]));
    const user = rows[0];

    // Same message and comparable timing whether the account exists or not —
    // otherwise login doubles as an account-enumeration oracle.
    const ok = user
      ? await verifyPassword(body.data.password, user.password_hash)
      : await verifyPassword(body.data.password, '$argon2id$v=19$m=19456,t=2,p=1$' +
          'AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');

    if (!user || !ok) throw unauthorized('Incorrect email or password');
    if (!user.active) throw unauthorized('This account is disabled');

    req.log.info({ userId: user.id, role: user.role }, 'login');
    return reply.send(await issue(user, req));
  });

  app.post('/api/auth/refresh', async (req, reply) => {
    const body = z.object({ refresh_token: z.string().min(1) }).safeParse(req.body);
    if (!body.success) throw badRequest('refresh_token is required');

    const hashed = hashToken(body.data.refresh_token);
    const { rows } = await withAnon((c) =>
      c.query<{ user_id: string }>('select * from session_touch($1)', [hashed]));
    if (!rows[0]) throw unauthorized('Invalid or expired refresh token');

    const uid = rows[0].user_id;
    const u = await withUser(uid, (c) =>
      c.query<AuthRow>(
        `select id, org_id, '' as password_hash, role, state_codes, active, full_name
           from users where id = $1`, [uid]));
    const user = u.rows[0];
    if (!user?.active) throw unauthorized('This account is disabled');

    // Rotate: the presented token is revoked as the replacement is issued, so a
    // stolen refresh token is usable at most once before it stops working.
    await withUser(uid, (c) =>
      c.query('update sessions set revoked_at = now() where token_hash = $1', [hashed]));

    return reply.send(await issue(user, req));
  });

  app.post('/api/auth/logout', { preHandler: (r) => app.authenticate(r) }, async (req, reply) => {
    const body = z.object({ refresh_token: z.string().optional(), all: z.boolean().optional() })
      .safeParse(req.body ?? {});
    const all = body.success && body.data.all;
    await req.db((c) =>
      all
        ? c.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null',
                  [req.user!.sub])
        : c.query('update sessions set revoked_at = now() where token_hash = $1',
                  [hashToken(body.success ? body.data.refresh_token ?? '' : '')]));
    return reply.code(204).send();
  });

  app.get('/api/auth/me', { preHandler: (r) => app.authenticate(r) }, async (req, reply) => {
    const { rows } = await req.db((c) =>
      c.query(`select u.id, u.email, u.full_name, u.role, u.state_codes, u.org_id,
                      o.name as org_name
                 from users u join organisations o on o.id = u.org_id
                where u.id = $1`, [req.user!.sub]));
    return reply.send(rows[0]);
  });

  app.post('/api/auth/password', { preHandler: (r) => app.authenticate(r) }, async (req, reply) => {
    const body = z.object({
      current_password: z.string().min(1), new_password: z.string().min(1),
    }).safeParse(req.body);
    if (!body.success) throw badRequest('current_password and new_password are required');

    const weak = checkPasswordStrength(body.data.new_password);
    if (weak) throw badRequest(weak);

    const { rows } = await withAnon((c) =>
      c.query<AuthRow>('select * from auth_lookup((select email from users where id = $1))',
                       [req.user!.sub]));
    if (!rows[0] || !(await verifyPassword(body.data.current_password, rows[0].password_hash))) {
      throw unauthorized('Current password is incorrect');
    }

    const hash = await hashPassword(body.data.new_password);
    await req.db(async (c) => {
      await c.query('update users set password_hash = $1 where id = $2', [hash, req.user!.sub]);
      // Changing a password invalidates every other session. Non-negotiable.
      await c.query(
        'update sessions set revoked_at = now() where user_id = $1 and revoked_at is null',
        [req.user!.sub]);
    });
    return reply.code(204).send();
  });
}

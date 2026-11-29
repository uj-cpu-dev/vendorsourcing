import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { verifyAccessToken, type Claims } from '../../lib/jwt.js';
import { unauthorized, forbidden } from '../../lib/errors.js';
import { withUser } from '../../lib/db.js';
import type pg from 'pg';

declare module 'fastify' {
  interface FastifyRequest {
    user?: Claims;
    /** Runs a query scoped to the caller. The ONLY way routes touch the DB. */
    db: <T>(fn: (c: pg.PoolClient) => Promise<T>) => Promise<T>;
  }
  interface FastifyInstance {
    authenticate: (req: FastifyRequest) => Promise<void>;
    requireAdmin: (req: FastifyRequest) => Promise<void>;
  }
}

export default fp(async function authPlugin(app: FastifyInstance) {
  app.decorateRequest('user', undefined);
  app.decorateRequest('db', null as never);

  app.decorate('authenticate', async (req: FastifyRequest) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw unauthorized('Missing bearer token');

    let claims: Claims;
    try {
      claims = await verifyAccessToken(header.slice(7));
    } catch (err) {
      // Distinguish expiry so the client knows to refresh rather than re-login.
      const code = (err as { code?: string }).code;
      throw unauthorized(
        code === 'ERR_JWT_EXPIRED' ? 'Token expired' : 'Invalid token',
      );
    }

    req.user = claims;
    // Bind the connection to this user. Every row the route sees is filtered
    // by Postgres from app.user_id, not by anything the route remembers to do.
    req.db = (fn) => withUser(claims.sub, fn);
  });

  app.decorate('requireAdmin', async (req: FastifyRequest) => {
    await app.authenticate(req);
    if (req.user?.role !== 'admin') throw forbidden('Admin role required');
  });
});

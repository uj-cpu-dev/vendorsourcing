import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { env } from '../lib/env.js';
import { AppError } from '../lib/errors.js';
import { TenantLeakError, appPool, closePools } from '../lib/db.js';
import authPlugin from './plugins/auth.js';
import authRoutes from './routes/auth.js';
import vendorRoutes from './routes/vendors.js';
import settingsRoutes from './routes/settings.js';
import coverageRoutes from './routes/coverage.js';
import jobRoutes from './routes/jobs.js';
import newsRoutes from './routes/news.js';
import noteRoutes from './routes/notes.js';
import osmRoutes from './routes/osm.js';
import mxRoutes from './routes/mx.js';

export async function build(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: env.NODE_ENV === 'test' ? 'silent' : 'info',
      redact: ['req.headers.authorization', 'req.body.password',
               'req.body.new_password', 'req.body.current_password',
               'req.body.refresh_token'],
    },
    trustProxy: true,          // Caddy sits in front; we want the real client IP
    bodyLimit: 1_048_576,
  });

  // Error handling is installed BEFORE any route registration. app.register()
  // creates a child encapsulation context, and a child created before the
  // handler exists inherits Fastify's default serialiser instead — which
  // silently produces a different response shape for every route in it.
  await app.register(cors, {
    origin: env.NODE_ENV === 'production' ? [`https://${env.APP_DOMAIN}`] : true,
    credentials: true,
  });
  app.setErrorHandler((err: Error & { validation?: unknown }, req, reply) => {
    if (err instanceof AppError) {
      req.log.warn({ code: err.code, status: err.status }, err.message);
      return reply.code(err.status)
        .send({ error: { code: err.code, message: err.message, details: err.details } });
    }

    // A leaked tenant setting is a security event, not a 500. Log it loudly.
    if (err instanceof TenantLeakError) {
      req.log.error({ err: err.message }, 'TENANT LEAK GUARD TRIPPED');
      return reply.code(500)
        .send({ error: { code: 'internal', message: 'Internal server error' } });
    }

    if ((err as { validation?: unknown }).validation) {
      return reply.code(400)
        .send({ error: { code: 'bad_request', message: err.message } });
    }

    req.log.error({ err }, 'unhandled error');
    return reply.code(500)
      .send({ error: { code: 'internal', message: 'Internal server error' } });
  });

  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).send({ error: { code: 'not_found', message: 'No such endpoint' } }));

  await app.register(authPlugin);
  await app.register(authRoutes);
  await app.register(vendorRoutes);
  await app.register(settingsRoutes);
  await app.register(coverageRoutes);
  await app.register(jobRoutes);
  await app.register(newsRoutes);
  await app.register(noteRoutes);
  await app.register(osmRoutes);
  await app.register(mxRoutes);

  app.get('/api/health', async () => {
    const { rows } = await appPool.query('select 1 as ok');
    return { status: 'ok', db: rows[0]?.ok === 1, version: 'day5' };
  });

  return app;
}

// Only start a listener when run directly; tests import build() instead.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop() ?? '')) {
  const app = await build();
  try {
    await app.listen({ port: env.PORT, host: '127.0.0.1' });
    app.log.info(`api listening on 127.0.0.1:${env.PORT}`);
  } catch (err) {
    app.log.error(err); process.exit(1);
  }

  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, async () => {
      app.log.info(`${sig} received, draining`);
      await app.close();
      await closePools();
      process.exit(0);
    });
  }
}

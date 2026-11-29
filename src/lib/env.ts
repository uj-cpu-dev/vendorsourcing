import { z } from 'zod';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Load .env if it exists, BEFORE validating.
 *
 * The API gets its environment from systemd's EnvironmentFile=, but the CLI
 * scripts (`npm run sweep`, `npm run crawl`, `create-admin`) are run by hand
 * and had nothing — so they failed at boot with "DATABASE_URL: expected
 * string, received undefined" and needed a `set -a; . ./.env` prefix that
 * nobody will remember.
 *
 * process.loadEnvFile() does NOT override variables already in the
 * environment, so systemd still wins in production and the test harness still
 * wins in tests. It also parses quoted values containing ( ) and ; correctly,
 * which bash does not unless they are quoted.
 */
const envFile = resolve(process.cwd(), '.env');
if (existsSync(envFile)) {
  try { process.loadEnvFile(envFile); } catch { /* malformed: let zod report it */ }
}

/**
 * Fail at boot, not at 3am. Every setting the process needs is validated here,
 * so a missing JWT_SECRET stops the service starting rather than producing
 * unverifiable tokens.
 */
/**
 * A Postgres URL whose credentials actually survive URL parsing.
 *
 * `z.string().min(1)` accepted
 *   postgres://app:HHFpDNk+nD8qNCyQesXmxaeOi+Ao4oTeWXaqe1iVB5U=@127.0.0.1:5432/db
 * which is not a valid URL — `+` decodes to a space and the `=` before `@`
 * makes the userinfo ambiguous. The process started happily and every request
 * returned a 500 with "Internal server error". That cost an hour of a deploy.
 *
 * Now it fails at boot, names the variable, and says what to do.
 */
const pgUrl = (label: string) =>
  z.string().min(1).superRefine((val, ctx) => {
    let u: URL;
    try {
      u = new URL(val);
    } catch {
      ctx.addIssue({ code: 'custom', message: `${label} is not a parseable URL` });
      return;
    }
    if (!/^postgres(ql)?:$/.test(u.protocol)) {
      ctx.addIssue({ code: 'custom', message: `${label} must start with postgres://` });
    }
    if (!u.hostname) ctx.addIssue({ code: 'custom', message: `${label} has no host` });
    if (!u.pathname.replace(/^\//, '')) {
      ctx.addIssue({ code: 'custom', message: `${label} has no database name` });
    }
    // The killer: characters that are legal in a password but must be
    // percent-encoded inside a URL.
    const raw = val.slice(val.indexOf('://') + 3, val.lastIndexOf('@'));
    if (raw.includes('@')) {
      ctx.addIssue({ code: 'custom',
        message: `${label} password contains an unencoded '@'` });
    }
    if (/[+/=]/.test(raw.split(':').slice(1).join(':'))) {
      ctx.addIssue({ code: 'custom', message:
        `${label} password contains + / or = which must be percent-encoded. ` +
        `Regenerate with: openssl rand -hex 32  (then ALTER ROLE to match)` });
    }
  });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  // 0 is valid and means "let the OS pick" — used by tests.
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  APP_DOMAIN: z.string().default('localhost'),

  DATABASE_URL: pgUrl('DATABASE_URL'),
  APP_DATABASE_URL: pgUrl('APP_DATABASE_URL'),
  // If set, every app-pool connection does SET ROLE <name>. Normally unset:
  // production connects as `app` directly. See src/lib/db.ts.
  APP_DB_ROLE: z.string().optional(),
  // Separate owner endpoint, used only by the test harness (PGlite's socket
  // server accepts one connection at a time, so the two pools need two ports).
  OWNER_DATABASE_URL: z.string().optional(),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(100).default(20),

  // 32 bytes minimum. A short secret is a forgeable token.
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_TTL: z.string().default('12h'),
  REFRESH_TTL_DAYS: z.coerce.number().int().positive().default(30),

  GOOGLE_PLACES_API_KEY: z.string().optional(),
  MONTHLY_QUERY_BUDGET: z.coerce.number().int().positive().default(1000),
  TEMPLATES_PER_PASS: z.coerce.number().int().min(1).max(7).default(2),
  MAX_PAGES: z.coerce.number().int().min(1).max(3).default(1),
  SERVICE_RADIUS_MILES: z.coerce.number().int().positive().default(25),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('\n');
  console.error(`\nInvalid environment:\n${issues}\n`);
  console.error('Check .env against .env.example.');
  console.error(
    'If values below a certain line are missing, look for an unquoted\n' +
      'value containing ( ) or ; — bash stops sourcing at the syntax error.\n',
  );
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;

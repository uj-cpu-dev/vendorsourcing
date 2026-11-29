#!/usr/bin/env node
/**
 * Set or reset a user's password. Replaces the PLACEHOLDER hash seeded on Day 1.
 *
 *   node dist/scripts/create-admin.js you@company.com
 *   node dist/scripts/create-admin.js you@company.com --role rep --states TX,AR
 *
 * Prompts for the password with echo off; never takes it as an argument, so it
 * cannot end up in shell history or the process list.
 */
import { createInterface } from 'node:readline';
import { ownerPool, closePools } from '../lib/db.js';
import { hashPassword, checkPasswordStrength } from '../lib/password.js';

function prompt(q: string, hidden = false): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((resolve) => {
    if (hidden) {
      const out = process.stdout as NodeJS.WriteStream & { muted?: boolean };
      out.muted = false;
      // @ts-expect-error readline internal, standard trick for hidden input
      rl._writeToOutput = function (s: string) { if (!out.muted) out.write(s); };
      rl.question(q, (a) => { out.muted = false; process.stdout.write('\n'); rl.close(); resolve(a); });
      out.muted = true;
    } else {
      rl.question(q, (a) => { rl.close(); resolve(a); });
    }
  });
}

const email = process.argv[2] ?? '';
if (!email) {
  console.error('usage: create-admin <email> [--role admin|rep] [--states TX,AR]');
  process.exit(1);
}
const roleArg = process.argv.indexOf('--role');
const role = (roleArg > -1 ? process.argv[roleArg + 1] : 'admin') ?? 'admin';
const statesArg = process.argv.indexOf('--states');
const states = statesArg > -1
  ? (process.argv[statesArg + 1] ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
  : [];

if (!['admin', 'rep'].includes(role)) { console.error('role must be admin or rep'); process.exit(1); }

const { rows } = await ownerPool.query('select id, org_id from users where email = $1', [email]);
const existing = rows[0];

if (!existing) {
  const orgs = await ownerPool.query('select id, name from organisations order by created_at limit 2');
  if (orgs.rows.length === 0) { console.error('No organisation exists. Seed one first.'); process.exit(1); }
  if (orgs.rows.length > 1) console.log(`Note: multiple organisations; using "${orgs.rows[0].name}"`);
  console.log(`Creating ${role} ${email} in "${orgs.rows[0].name}"`);
} else {
  console.log(`Updating existing user ${email}`);
}

const p1 = await prompt('Password: ', true);
const p2 = await prompt('Confirm:  ', true);

if (p1 !== p2) { console.error('Passwords do not match.'); await closePools(); process.exit(1); }
const weak = checkPasswordStrength(p1);
if (weak) { console.error(weak); await closePools(); process.exit(1); }

const hash = await hashPassword(p1);

if (existing) {
  await ownerPool.query(
    `update users set password_hash = $1, role = $2, state_codes = $3, active = true
      where id = $4`, [hash, role, states, existing.id]);
  // Any existing session was issued against the old password.
  await ownerPool.query(
    'update sessions set revoked_at = now() where user_id = $1 and revoked_at is null',
    [existing.id]);
} else {
  const org = await ownerPool.query('select id from organisations order by created_at limit 1');
  await ownerPool.query(
    `insert into users (org_id, email, password_hash, role, state_codes)
     values ($1,$2,$3,$4,$5)`, [org.rows[0].id, email, hash, role, states]);
}

console.log(`\n  Done. ${email} is ${role}${states.length ? ` scoped to ${states.join(', ')}` : ''}.`);
console.log('  Existing sessions revoked.\n');
await closePools();

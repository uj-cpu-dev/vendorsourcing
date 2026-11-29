import { hash, verify, Algorithm } from '@node-rs/argon2';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

/**
 * argon2id at OWASP's minimum: 19 MiB, 2 iterations, parallelism 1.
 * Rust bindings with prebuilt binaries, so no node-gyp on deploy.
 */
const OPTS = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };

export const hashPassword = (plain: string) => hash(plain, OPTS);

export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  // Seed rows carry 'PLACEHOLDER' until an admin password is set. It is not a
  // valid argon2 encoding, so verify() would throw — treat it as "no password".
  if (!stored || !stored.startsWith('$argon2')) return false;
  try {
    return await verify(stored, plain, OPTS);
  } catch {
    return false;
  }
}

/**
 * Refresh tokens: 256 bits of entropy, stored only as a SHA-256 digest.
 * A database leak therefore cannot mint sessions. SHA-256 rather than argon2
 * is correct here — the input is already high-entropy, so there is nothing to
 * brute-force, and refresh happens on a hot path.
 */
export const newRefreshToken = () => randomBytes(32).toString('base64url');
export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

const MIN = 12;
export function checkPasswordStrength(p: string): string | null {
  if (p.length < MIN) return `Password must be at least ${MIN} characters`;
  if (/^\d+$/.test(p)) return 'Password must not be only digits';
  const common = ['password', 'qwerty', '11111111', 'letmein', 'welcome', 'admin123'];
  if (common.some((c) => p.toLowerCase().includes(c))) return 'Password is too common';
  return null;
}

import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { env } from './env.js';

const key = new TextEncoder().encode(env.JWT_SECRET);
const ISS = 'vendorsourcing';
const AUD = 'vendorsourcing-api';

export interface Claims extends JWTPayload {
  sub: string;             // user id
  org: string;             // organisation id
  role: 'admin' | 'rep';
  states: string[];        // rep scope; empty for admin
}

/** Input shape for minting. Declared separately: Omit<> over an interface with
 *  an index signature strips the very fields we need. */
export interface NewTokenInput {
  sub: string;
  org: string;
  role: 'admin' | 'rep';
  states: string[];
}

export async function signAccessToken(c: NewTokenInput) {
  return new SignJWT({ org: c.org, role: c.role, states: c.states })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(c.sub)
    .setIssuer(ISS)
    .setAudience(AUD)
    .setIssuedAt()
    .setExpirationTime(env.JWT_TTL)
    .sign(key);
}

export async function verifyAccessToken(token: string): Promise<Claims> {
  const { payload } = await jwtVerify(token, key, {
    issuer: ISS,
    audience: AUD,
    algorithms: ['HS256'],   // pinned: never let the token choose its own algorithm
  });
  return payload as Claims;
}

/**
 * The claims are a convenience for routing and UI, NOT the security boundary.
 * Row scoping is enforced in Postgres from app.user_id, so a tampered `states`
 * claim changes nothing about which rows come back. Both layers have to agree
 * before data moves.
 */

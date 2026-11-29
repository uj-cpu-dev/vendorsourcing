/**
 * Email discovery and classification, ported from find_vendors.py v3.
 *
 * v3's central argument (L20-42) is that hard bounces come from addresses that
 * do not EXIST, not from addresses being generic — and the MX check already
 * catches the ones that fail. So this CLASSIFIES rather than deletes:
 *
 *   HIGH    a named person on the company's own domain
 *   MEDIUM  a shared inbox (info@, office@) on their own domain
 *   LOW     a free provider, or anything off-domain
 *
 * Only genuinely undeliverable prefixes — noreply, postmaster, abuse — are
 * hard-rejected. Deleting every role address would discard roughly 75% of
 * genuine small-contractor emails while preventing almost no bounces.
 *
 * Pure functions. Diffed against the Python in test/email.test.mjs.
 */

export type EmailKind = 'named' | 'role' | 'free' | 'system';
export type Confidence = 'HIGH' | 'MEDIUM' | 'LOW' | 'REJECT';

export interface RefSets {
  noiseDomains: Set<string>;
  blockedDomains: Set<string>;
  undeliverablePrefixes: Set<string>;
  rolePrefixes: Set<string>;
  disposableDomains: Set<string>;
  freeEmailDomains: Set<string>;
}

/** v3 L154. Order matters: the crawl stops early on a HIGH-confidence hit. */
export const CONTACT_PATHS = [
  '', '/contact', '/contact-us', '/contactus', '/about', '/about-us',
  '/get-a-quote', '/quote', '/request-service', '/estimate',
  '/free-estimate', '/schedule', '/connect', '/email-us',
];

/** v3 L160. Rotated per request. */
export const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0',
];

// Boundary-anchored and bounded.
//
// The previous pattern had nothing anchoring where a match could begin, so
// with /g the engine started at every one of a page's characters and greedily
// consumed the rest of the surrounding alphanumeric run looking for an '@'
// that was not there. A run of k characters cost k^2. One Shopify page with an
// inline base64 blob took 34.7 SECONDS, froze all 20 crawl workers (Node is
// single-threaded) and tripped the systemd watchdog every time.
//
// The lookbehind means a run is rejected in one character check instead of k.
// Domain labels are now dot-free with explicit separators, so the class and
// the literal dot no longer compete for the same characters. Local part is
// capped at RFC 5321's 64.
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,24}(?![A-Za-z0-9.-])/g;
const MAILTO_RE = /mailto:([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,24})/gi;
const PLACEHOLDER_LOCAL =
  /^(test|demo|sample|example|fake|temp|tmp|spam|junk|your|name|firstname|lastname|username|user|123|abc|xyz)$/i;

/** v3 L680 */
const ASSET_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'bmp',
  'tiff', 'css', 'js', 'pdf', 'zip', 'woff', 'woff2', 'mp4', 'webm', 'json', 'xml', 'map']);

/** Python's str.strip(chars) removes those characters from BOTH ends. */
function stripChars(s: string, chars: string): string {
  let a = 0, b = s.length;
  while (a < b && chars.includes(s[a]!)) a++;
  while (b > a && chars.includes(s[b - 1]!)) b--;
  return s.slice(a, b);
}

export const normalise = (raw: string) =>
  stripChars(raw.trim(), '.,;:').toLowerCase();

/** v3 L658. Deliberately stricter than the extraction regex. */
export function syntaxOk(email: string): boolean {
  if ((email.match(/@/g) ?? []).length !== 1) return false;
  const [local, domain] = email.split('@') as [string, string];
  if (!local || !domain || local.length > 64 || domain.length > 253) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (domain.startsWith('-') || domain.endsWith('-') || domain.includes('..')) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1]!;
  if (tld.length < 2 || !/^[A-Za-z]+$/.test(tld)) return false;
  return /^[A-Za-z0-9._%+\-]+$/.test(local) && /^[A-Za-z0-9.\-]+$/.test(domain);
}

/** v3 L620, reused for the noise sets: exact or suffix. */
function inSet(domain: string, set: Set<string>): boolean {
  if (!domain) return false;
  const d = domain.toLowerCase();
  for (const b of set) if (d === b || d.endsWith('.' + b)) return true;
  return false;
}

/** v3 L685. The junk an email regex reliably scrapes off a web page. */
export function isNoise(email: string, sets: RefSets): boolean {
  const [local, domain] = email.split('@') as [string, string];

  // Retina image references: logo@2x.png, icon@3x.jpg. The '@' makes them look
  // like addresses, so the whole string is checked.
  if (/@[123]x\b/.test(email)) return true;

  for (const e of ASSET_EXT) if (local.toLowerCase().endsWith('.' + e)) return true;
  const lastLabel = domain.toLowerCase().split('.').pop() ?? '';
  if (ASSET_EXT.has(lastLabel)) return true;

  if (inSet(domain, sets.noiseDomains)) return true;
  if (inSet(domain, sets.blockedDomains)) return true;
  if (PLACEHOLDER_LOCAL.test(local)) return true;
  if (/^\d+$/.test(local)) return true;
  if (local.length < 2) return true;
  return false;
}

/**
 * v3 L714. The order is load-bearing: the free-provider check comes BEFORE the
 * role check, so info@gmail.com grades as `free`/LOW, not `role`.
 */
export function classify(
  email: string, siteDomain: string, sets: RefSets,
): { kind: EmailKind; confidence: Confidence } {
  const [local, domain] = email.split('@') as [string, string];
  const stripped = local.replaceAll('-', '').replaceAll('_', '').replaceAll('.', '');
  // Suffix match, not substring — v1 counted notacme.com as own-domain for
  // acme.com. Fixed upstream in v3 and adopted here.
  const onDomain = !!siteDomain &&
    (domain === siteDomain || domain.endsWith('.' + siteDomain));

  if (sets.undeliverablePrefixes.has(local) || sets.undeliverablePrefixes.has(stripped)) {
    return { kind: 'system', confidence: 'REJECT' };
  }
  if (sets.freeEmailDomains.has(domain)) return { kind: 'free', confidence: 'LOW' };
  if (sets.rolePrefixes.has(local) || sets.rolePrefixes.has(stripped)) {
    return { kind: 'role', confidence: onDomain ? 'MEDIUM' : 'LOW' };
  }
  if (!onDomain) return { kind: 'named', confidence: 'LOW' };
  return { kind: 'named', confidence: 'HIGH' };
}

export interface EvaluateOptions {
  strictNamed?: boolean;   // discard role addresses entirely
  allowFree?: boolean;     // keep gmail/yahoo
}

export interface EvaluatedEmail {
  address: string;
  kind: EmailKind;
  confidence: Confidence;
}

/**
 * v3 L782 evaluate(), minus the MX step — DNS is async and cached separately,
 * so the caller does it. Returns null with a reason, so the rejection counter
 * can explain a disappointing search.
 */
export function evaluateAddress(
  raw: string, siteDomain: string, sets: RefSets, opts: EvaluateOptions = {},
): { email: EvaluatedEmail | null; reason: string } {
  const address = normalise(raw);

  if (!syntaxOk(address)) return { email: null, reason: 'invalid syntax' };
  if (isNoise(address, sets)) return { email: null, reason: 'noise (asset/CDN/placeholder)' };

  const [local, domain] = address.split('@') as [string, string];
  const stripped = local.replaceAll('-', '').replaceAll('_', '').replaceAll('.', '');

  if (sets.undeliverablePrefixes.has(local) || sets.undeliverablePrefixes.has(stripped)) {
    return { email: null, reason: 'send-only mailbox (noreply etc.)' };
  }
  if (sets.disposableDomains.has(domain)) {
    return { email: null, reason: 'disposable domain' };
  }

  const { kind, confidence } = classify(address, siteDomain, sets);

  if (kind === 'role' && opts.strictNamed) {
    return { email: null, reason: 'shared inbox (strict mode on)' };
  }
  if (kind === 'free' && opts.allowFree === false) {
    return { email: null, reason: 'free provider (blocked by choice)' };
  }

  return { email: { address, kind, confidence }, reason: '' };
}

/**
 * A mailto: href is percent-encoded. The page text is not.
 *
 * `%` is a legal character in an email local part, so it is in the extraction
 * regex — which means `mailto:%20info@example.com` matched and we stored the
 * literal address `%20info@example.com`. That is not an address anyone can
 * send to, and one of them is sitting in the live table right now.
 *
 * Decoding is reading what the site published, not inventing it: the href
 * says `info@example.com` with a leading space the author left in. It is the
 * same address, correctly parsed. We are still recording only what is on the
 * vendor's own site — nothing here constructs an address that was not there.
 *
 * Guarded, because `decodeURIComponent` throws on a lone `%` (which a real
 * local part may legitimately contain), and re-checked against the regex,
 * because decoding could in principle produce something that is no longer an
 * address. If either fails we keep the raw capture and let `syntaxOk` and the
 * MX check reject it downstream, exactly as before.
 */
function decodePercent(raw: string): string {
  if (!raw.includes('%')) return raw;
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return raw; }
  const trimmed = decoded.trim();
  return /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/.test(trimmed)
    ? trimmed : raw;
}

/**
 * Both mailto: hrefs and bare page text, exactly as v3 L860 does.
 *
 * The decode runs over BOTH passes, not just the mailto one. `EMAIL_RE` scans
 * the whole document including the raw href, so decoding only the mailto
 * capture would have fixed one copy and let the second pass add the broken
 * one straight back.
 */
export function extractAddresses(html: string): Set<string> {
  const out = new Set<string>();
  for (const m of html.matchAll(MAILTO_RE)) out.add(decodePercent(m[1]!).toLowerCase());
  for (const m of html.matchAll(EMAIL_RE)) out.add(decodePercent(m[0]!).toLowerCase());
  return out;
}

const ORDER: Record<string, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };
export const byConfidence = (a: EvaluatedEmail, b: EvaluatedEmail) =>
  (ORDER[a.confidence] ?? 3) - (ORDER[b.confidence] ?? 3);

/** Mirrors migration 011's email_rank(), so ordering agrees in SQL and in code. */
export function rankScore(kind: EmailKind, confidence: Confidence): number {
  if (confidence === 'HIGH') return 100;
  if (confidence === 'MEDIUM') return 90;
  if (confidence === 'LOW') return kind === 'named' ? 50 : kind === 'role' ? 40 : 30;
  return 0;
}

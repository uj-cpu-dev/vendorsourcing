/**
 * The ported filter logic from find_vendors.py v3.0.
 *
 * Pure functions, no I/O, no database — so they can be diffed directly against
 * the Python over identical inputs. See test/filters.test.mjs, which runs both
 * implementations over the same records and asserts identical decisions.
 *
 * Every function below names the v3 line it corresponds to. If you change one,
 * change the Python or accept the divergence deliberately.
 */

export interface RawPlace {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  nationalPhoneNumber?: string;
  websiteUri?: string;
  rating?: number;
  userRatingCount?: number;
  businessStatus?: string;
  addressComponents?: Array<{ shortText?: string; longText?: string; types?: string[] }>;
}

export interface Vendor {
  placeId: string;
  name: string;
  address: string;
  state: string;
  phone: string;
  website: string;
  domain: string;
  rating: number;
  reviews: number;
  foundIn: string;
}

export interface FilterSettings {
  minRating: number;
  minReviews: number;
  /** v3 has a single `state`; we carry the town's allowed_states, which is a
   *  superset for border markets (Moorhead -> {MN,ND}). An empty array means
   *  no state filtering, matching v3's `if s.state and v.state`. */
  allowedStates: string[];
}

/** v3 L592: administrative_area_level_1 shortText, ZIP regex as fallback. */
export function stateFromPlace(raw: RawPlace): string {
  for (const c of raw.addressComponents ?? []) {
    if ((c.types ?? []).includes('administrative_area_level_1')) {
      const short = (c.shortText ?? '').toUpperCase();
      if (short.length === 2) return short;
    }
  }
  const m = /,\s*([A-Z]{2})\s+\d{5}/.exec(raw.formattedAddress ?? '');
  return m?.[1] ?? '';
}

/** v3 L485: netloc lowercased with ONE leading "www." removed. */
export function domainOf(website: string): string {
  if (!website) return '';
  let url = website;
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  let host: string;
  try {
    host = new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
  return host.startsWith('www.') ? host.slice(4) : host;
}

/** v3 L620: suffix match, not exact. `pro.angi.com` IS blocked. */
export function domainBlocked(domain: string, blocklist: Iterable<string>): boolean {
  if (!domain) return false;
  const d = domain.toLowerCase();
  for (const b of blocklist) {
    const p = b.toLowerCase();
    if (d === p || d.endsWith('.' + p)) return true;
  }
  return false;
}

export function parsePlace(raw: RawPlace, foundIn: string): Vendor {
  const website = raw.websiteUri ?? '';
  return {
    placeId: raw.id ?? '',
    name: (raw.displayName?.text ?? '').trim(),
    address: raw.formattedAddress ?? '',
    state: stateFromPlace(raw),
    phone: raw.nationalPhoneNumber ?? '',
    website,
    domain: domainOf(website),
    // v3 L614: `raw.get("rating") or 0.0` — a missing rating becomes 0.0 and is
    // therefore dropped by any minRating above zero. Note `or` also treats an
    // explicit 0.0 as 0.0, so the JS `?? 0` differs only for null vs 0, which
    // Places never returns.
    rating: raw.rating ?? 0,
    reviews: raw.userRatingCount ?? 0,
    foundIn,
  };
}

/**
 * v3 L626 vendor_passes. Order matters — not for the result, which is a plain
 * AND, but because the FIRST failing check is the reason recorded in the
 * rejections counter, and that counter is what you read when a search
 * under-delivers.
 */
export function vendorPasses(
  v: Vendor,
  s: FilterSettings,
  blocklist: Iterable<string>,
): { ok: boolean; reason: string } {
  if (!v.name) return { ok: false, reason: 'no name' };
  if (domainBlocked(v.domain, blocklist)) return { ok: false, reason: 'lead-gen directory' };
  // v3: `if s.state and v.state and v.state != s.state`. An unparseable state
  // skips the check entirely — deliberate, and documented in PORTING.md.
  if (s.allowedStates.length > 0 && v.state && !s.allowedStates.includes(v.state)) {
    return { ok: false, reason: `out of state (${v.state})` };
  }
  if (v.rating < s.minRating) return { ok: false, reason: `rating ${v.rating || 'none'}` };
  if (v.reviews < s.minReviews) return { ok: false, reason: `${v.reviews} reviews` };
  return { ok: true, reason: '' };
}

/**
 * Collapse a rejection reason to a stable CODE for counting and storage.
 *
 * v3's reason strings embed the offending value — "rating 3.9", "24 reviews",
 * "out of state (ND)". Those strings are asserted against the Python in the
 * differential test, so they stay as they are. But counting them raw makes the
 * rejection table useless: the Day 4 pilot printed twenty-one separate rows
 * ("1 reviews", "12 reviews", "7 reviews"...) instead of one line reading
 * "reviews: 62", which is the number you actually need.
 */
export function reasonCode(reason: string): string {
  if (!reason) return '';
  if (reason.startsWith('no name')) return 'no name';
  if (reason.startsWith('lead-gen')) return 'lead-gen directory';
  if (reason.startsWith('out of state')) return 'out of state';
  if (reason.startsWith('rating')) return 'rating';
  if (/reviews$/.test(reason)) return 'reviews';
  return reason;
}

/**
 * v3 L529 build_queries. ONE shared set of seven phrasings; {trade} is
 * substituted in and {city} carries the state ("Ashburn, VA"), exactly as the
 * CLI does. Templates come from the database so they are tunable without a
 * deploy; this only performs the substitution.
 */
export function buildQueries(templates: string[], trade: string, city: string): string[] {
  return templates.map((t) => t.replaceAll('{trade}', trade).replaceAll('{city}', city));
}

/**
 * Build queries across several words for the same trade.
 *
 * The v3 script had one word per trade because the US has one word per trade.
 * Elsewhere a contractor may advertise as any of two or three — "heating
 * engineer", "boiler engineer", "gas safe engineer" — and Places matches on
 * the words, so searching only the first misses the rest.
 *
 * Interleaved rather than grouped: template 1 for every term, THEN template 2.
 * A job capped at two queries should try two different WORDS before it tries
 * two phrasings of the same word, because the words find different companies
 * and the phrasings mostly find the same ones.
 */
export function buildLocalisedQueries(
  templates: string[], terms: string[], city: string,
): string[] {
  const words = terms.filter((t) => t && t.trim()).map((t) => t.trim());
  if (words.length === 0) return [];

  const out: string[] = [];
  const seen = new Set<string>();

  for (const template of templates) {
    for (const term of words) {
      const q = template.replaceAll('{trade}', term).replaceAll('{city}', city);
      // Two terms can collapse to the same string once substituted. Paying
      // Google twice for an identical query is the one thing this whole
      // budget system exists to prevent.
      const key = q.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(q);
    }
  }
  return out;
}

/**
 * How a place should be written in a Places query, for its country.
 *
 * The v3 script hard-coded "Town, ST" because it only ever saw the US. That
 * form is wrong elsewhere: Australians write "Parramatta NSW" with no comma,
 * and a German search reads better as just the town — "Charlottenburg, Berlin"
 * looks like a street address to Places and narrows the result set.
 *
 * `address_form` comes from the countries table and travels with each claim,
 * so this stays a pure string substitution with no lookup.
 */
export function formatPlace(
  addressForm: string | null | undefined,
  town: string,
  region: string | null | undefined,
): string {
  const form = addressForm && addressForm.includes('{town}')
    ? addressForm
    : '{town}, {region}';

  const out = form
    .replaceAll('{town}', town)
    .replaceAll('{region}', region ?? '');

  // A form that expects a region, given none, leaves a dangling separator —
  // "Fargo, " searches worse than "Fargo".
  return out.replace(/[,\s]+$/, '').replace(/\s{2,}/g, ' ').trim();
}

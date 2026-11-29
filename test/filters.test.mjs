/**
 * Differential test: the TypeScript port vs find_vendors.py v3, over identical
 * records.
 *
 * The expected values in places_cases.json were produced by CALLING v3's own
 * parse_place() and vendor_passes() — they are not something I wrote down.
 * Regenerate with:
 *
 *   python3 test/fixtures/gen_places.py path/to/find_vendors_v3.py \
 *     > test/fixtures/places_cases.json
 *
 * If this passes, the port agrees with the CLI on every accept, every reject,
 * and every reason, across 1,200 cases weighted toward the edges.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parsePlace, vendorPasses, domainBlocked, domainOf, stateFromPlace, buildQueries, formatPlace, buildLocalisedQueries }
  from '../dist/worker/filters.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(join(HERE, 'fixtures/places_cases.json'), 'utf8'));

describe('port equivalence with find_vendors.py v3', () => {
  test(`${fx.cases.length} cases: parse and verdict match the Python exactly`, () => {
    const settings = (sf) => ({
      minRating: fx.min_rating, minReviews: fx.min_reviews,
      allowedStates: sf ? [sf] : [],
    });

    const mismatches = [];
    let schemeless = 0;
    for (const [i, cse] of fx.cases.entries()) {
      const site = cse.raw.websiteUri ?? '';
      // KNOWN, DELIBERATE DIVERGENCE — see the dedicated suite below.
      // urlparse('acme.com').netloc is '' in Python, so v3 reports no domain
      // for a schemeless URL. We resolve it. Excluded here, pinned there.
      if (site && !/^https?:\/\//i.test(site)) { schemeless++; continue; }
      const v = parsePlace(cse.raw, 'Springfield, XX');
      const got = vendorPasses(v, settings(cse.state_filter), fx.blocklist);
      const e = cse.expect;

      const diffs = [];
      if (v.name !== e.name)       diffs.push(`name ${JSON.stringify(v.name)} != ${JSON.stringify(e.name)}`);
      if (v.state !== e.state)     diffs.push(`state ${JSON.stringify(v.state)} != ${JSON.stringify(e.state)}`);
      if (v.domain !== e.domain)   diffs.push(`domain ${JSON.stringify(v.domain)} != ${JSON.stringify(e.domain)}`);
      if (v.rating !== e.rating)   diffs.push(`rating ${v.rating} != ${e.rating}`);
      if (v.reviews !== e.reviews) diffs.push(`reviews ${v.reviews} != ${e.reviews}`);
      if (got.ok !== e.ok)         diffs.push(`ok ${got.ok} != ${e.ok}`);
      if (got.reason !== e.reason) diffs.push(`reason ${JSON.stringify(got.reason)} != ${JSON.stringify(e.reason)}`);

      if (diffs.length) {
        mismatches.push(`#${i} state_filter=${JSON.stringify(cse.state_filter)} ` +
          `${JSON.stringify(cse.raw.websiteUri ?? '')}\n      ` + diffs.join('\n      '));
      }
    }
    assert.equal(mismatches.length, 0,
      `\n${mismatches.slice(0, 12).join('\n')}\n(${mismatches.length} total)`);
    assert.ok(schemeless > 0, 'fixture should still contain schemeless cases');
  });

  test('accepted and rejected are both well represented', () => {
    const s = { minRating: fx.min_rating, minReviews: fx.min_reviews, allowedStates: [] };
    let ok = 0;
    for (const c of fx.cases) if (vendorPasses(parsePlace(c.raw, 'x'), s, fx.blocklist).ok) ok++;
    assert.ok(ok > 20, `only ${ok} accepted — fixture is not exercising the happy path`);
    assert.ok(ok < fx.cases.length - 20, 'fixture is not exercising rejections');
  });
});

describe('suffix blocklist (v3 L620 — the A4 fix)', () => {
  const bl = ['angi.com', 'yelp.com'];
  test('exact match blocked', () => assert.equal(domainBlocked('angi.com', bl), true));
  test('SUBDOMAIN blocked — this is what v1 got wrong',
    () => assert.equal(domainBlocked('pro.angi.com', bl), true));
  test('deep subdomain blocked', () => assert.equal(domainBlocked('a.b.angi.com', bl), true));
  test('lookalike NOT blocked', () => assert.equal(domainBlocked('notangi.com', bl), false));
  test('suffix-of-name NOT blocked', () => assert.equal(domainBlocked('myangi.com', bl), false));
  test('empty domain is not blocked', () => assert.equal(domainBlocked('', bl), false));
});

describe('domain extraction', () => {
  for (const [input, want] of [
    ['https://www.acme.com/contact', 'acme.com'],
    ['http://acme.com', 'acme.com'],
    ['acme.com', 'acme.com'],
    ['https://WWW.ACME.COM', 'acme.com'],
    ['https://www.www.acme.com', 'www.acme.com'],   // v3 strips ONE www only
    ['', ''],
    ['not a url at all', ''],
  ]) test(`${JSON.stringify(input)} -> ${JSON.stringify(want)}`,
    () => assert.equal(domainOf(input), want));
});

describe('state resolution', () => {
  test('addressComponents wins over the address string', () => {
    assert.equal(stateFromPlace({
      formattedAddress: '1 Main St, Fargo, ND 58102, USA',
      addressComponents: [{ shortText: 'MN', types: ['administrative_area_level_1'] }],
    }), 'MN');
  });
  test('falls back to the ZIP regex', () => {
    assert.equal(stateFromPlace({ formattedAddress: '1 Main St, Fargo, ND 58102, USA' }), 'ND');
  });
  test('no ZIP and no components yields empty — check is then skipped', () => {
    assert.equal(stateFromPlace({ formattedAddress: 'Fargo, ND, USA' }), '');
  });
});

describe('query building (v3 L529)', () => {
  test('{city} carries the state; there is no {state} token', () => {
    const q = buildQueries(['{trade} in {city}', 'licensed {trade} {city}'],
                           'plumber', 'Moorhead, MN');
    assert.deepEqual(q, ['plumber in Moorhead, MN', 'licensed plumber Moorhead, MN']);
  });
});

describe('DELIBERATE DIVERGENCE: schemeless websiteUri', () => {
  /**
   * v3 L485 does urlparse(website).netloc. With no scheme, urlparse treats the
   * whole string as a path and netloc is '' — so v3 reports NO DOMAIN.
   *
   * That is not cosmetic. `domain` drives three things: the blocklist, the
   * franchise de-duplication, and own-domain email classification. An empty
   * domain means a schemeless lead-gen URL SKIPS THE BLOCKLIST ENTIRELY.
   *
   * We resolve the host instead. Google's websiteUri always carries a scheme,
   * so this is theoretical today — but it is a divergence, so it is pinned
   * here rather than left to be discovered.
   */
  test('we extract a domain where v3 returns empty', () => {
    assert.equal(domainOf('acmeplumbing.com'), 'acmeplumbing.com');
    const withScheme = domainOf('https://acmeplumbing.com');
    assert.equal(domainOf('acmeplumbing.com'), withScheme,
      'scheme should not change the answer');
  });

  test('the consequence: a schemeless blocklisted host is caught by us, not by v3', () => {
    const bl = ['angi.com'];
    // v3: domain === '' -> domainBlocked('') -> false -> vendor KEPT
    assert.equal(domainBlocked('', bl), false);
    // ours: resolved -> blocked
    assert.equal(domainBlocked(domainOf('angi.com'), bl), true);
  });

  test('non-URL junk still yields no domain rather than nonsense', () => {
    assert.equal(domainOf('not a url at all'), '');
    assert.equal(domainOf(''), '');
  });
});

describe('formatPlace — per-country address form', () => {
  test('US keeps the comma the v3 script used', () => {
    assert.equal(formatPlace('{town}, {region}', 'Fargo', 'ND'), 'Fargo, ND');
  });

  test('Australia has no comma', () => {
    assert.equal(formatPlace('{town} {region}', 'Parramatta', 'NSW'),
      'Parramatta NSW');
  });

  test('a town-only country drops the region entirely', () => {
    assert.equal(formatPlace('{town}', 'Charlottenburg', 'Berlin'),
      'Charlottenburg');
  });

  test('a missing region leaves no dangling separator', () => {
    // "Fargo, " searches worse than "Fargo".
    assert.equal(formatPlace('{town}, {region}', 'Fargo', null), 'Fargo');
    assert.equal(formatPlace('{town} {region}', 'Parramatta', ''), 'Parramatta');
  });

  test('a malformed form falls back rather than producing nonsense', () => {
    assert.equal(formatPlace('', 'Fargo', 'ND'), 'Fargo, ND');
    assert.equal(formatPlace(null, 'Fargo', 'ND'), 'Fargo, ND');
    assert.equal(formatPlace('no placeholders here', 'Fargo', 'ND'), 'Fargo, ND');
  });

  test('a long UK county survives — it is text, not char(2)', () => {
    assert.equal(formatPlace('{town}, {region}', 'Croydon', 'Greater London'),
      'Croydon, Greater London');
  });
});

describe('buildLocalisedQueries — several words for one trade', () => {
  test('one term behaves exactly like the old builder', () => {
    const q = buildLocalisedQueries(
      ['{trade} in {city}', 'local {trade} {city}'], ['plumber'], 'Fargo, ND');
    assert.deepEqual(q, ['plumber in Fargo, ND', 'local plumber Fargo, ND']);
  });

  test('terms are interleaved, not grouped', () => {
    // A job capped at two queries must try two different WORDS before two
    // phrasings of the same word — the words find different companies, the
    // phrasings mostly find the same ones.
    const q = buildLocalisedQueries(
      ['{trade} in {city}', 'local {trade} {city}'],
      ['heating engineer', 'gas safe engineer'], 'Croydon, Greater London');

    assert.equal(q[0], 'heating engineer in Croydon, Greater London');
    assert.equal(q[1], 'gas safe engineer in Croydon, Greater London');
    assert.equal(q[2], 'local heating engineer Croydon, Greater London');
  });

  test('duplicate queries are never issued twice', () => {
    // Two terms can collapse to the same string once substituted. Paying
    // Google twice for an identical query is what the budget system exists
    // to prevent.
    const q = buildLocalisedQueries(
      ['{trade} {city}'], ['plumber', 'plumber', 'Plumber'], 'Sydney NSW');
    // Case-INSENSITIVE, deliberately: Google treats "plumber X" and
    // "Plumber X" as the same search and would bill for both.
    assert.deepEqual(q, ['plumber Sydney NSW']);

    const exact = buildLocalisedQueries(['{trade} {city}'], ['a', 'a'], 'X');
    assert.equal(exact.length, 1);
  });

  test('blank and whitespace terms are ignored', () => {
    const q = buildLocalisedQueries(
      ['{trade} {city}'], ['plumber', '', '   ', null], 'Fargo');
    assert.deepEqual(q, ['plumber Fargo']);
  });

  test('no usable terms produces no queries rather than a broken one', () => {
    // "  in Fargo, ND" would be a billed call that finds nothing.
    assert.deepEqual(buildLocalisedQueries(['{trade} in {city}'], [], 'Fargo'), []);
    assert.deepEqual(buildLocalisedQueries(['{trade} in {city}'], ['', ' '], 'Fargo'), []);
  });
});

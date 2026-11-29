/**
 * Differential test: the TypeScript email classifier vs find_vendors.py v3.
 *
 * Expected values in email_cases.json come from calling v3's own syntax_ok(),
 * is_noise() and classify(). 1,233 cases across every local-part shape, domain
 * class and site-domain relationship.
 *
 *   python3 test/fixtures/gen_emails.py path/to/find_vendors_v3.py \
 *     > test/fixtures/email_cases.json
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  normalise, syntaxOk, isNoise, classify, evaluateAddress,
  extractAddresses, rankScore, byConfidence,
} from '../dist/worker/email.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(join(HERE, 'fixtures/email_cases.json'), 'utf8'));

const S = fx.sets;
const sets = {
  noiseDomains: new Set(S.noise_domains),
  blockedDomains: new Set(S.blocked_domains),
  undeliverablePrefixes: new Set(S.undeliverable_prefixes),
  rolePrefixes: new Set(S.role_prefixes),
  disposableDomains: new Set(S.disposable_domains),
  freeEmailDomains: new Set(S.free_email_domains),
};

describe('port equivalence with find_vendors.py v3', () => {
  test(`${fx.cases.length} cases: normalise, syntax, noise and classification match`, () => {
    const bad = [];
    for (const [i, c] of fx.cases.entries()) {
      const norm = normalise(c.raw);
      const diffs = [];
      if (norm !== c.normalised) diffs.push(`normalise ${JSON.stringify(norm)} != ${JSON.stringify(c.normalised)}`);

      const ok = syntaxOk(norm);
      if (ok !== c.syntax_ok) diffs.push(`syntaxOk ${ok} != ${c.syntax_ok}`);

      if (c.syntax_ok) {
        const noise = isNoise(norm, sets);
        if (noise !== c.is_noise) diffs.push(`isNoise ${noise} != ${c.is_noise}`);
        const got = classify(norm, c.site, sets);
        if (got.kind !== c.kind) diffs.push(`kind ${got.kind} != ${c.kind}`);
        if (got.confidence !== c.confidence) diffs.push(`confidence ${got.confidence} != ${c.confidence}`);
      }
      if (diffs.length) bad.push(`#${i} ${JSON.stringify(c.raw)} site=${JSON.stringify(c.site)}\n      ${diffs.join('\n      ')}`);
    }
    assert.equal(bad.length, 0, `\n${bad.slice(0, 12).join('\n')}\n(${bad.length} total)`);
  });
});

describe('the classification order is load-bearing', () => {
  test('info@gmail.com is free/LOW, NOT role — the free check precedes the role check', () => {
    const r = classify('info@gmail.com', 'acme.com', sets);
    assert.equal(r.kind, 'free');
    assert.equal(r.confidence, 'LOW');
  });
  test('info@ on their own domain is role/MEDIUM — kept, not deleted', () => {
    const r = classify('info@acmeplumbing.com', 'acmeplumbing.com', sets);
    assert.deepEqual(r, { kind: 'role', confidence: 'MEDIUM' });
  });
  test('a named person on their own domain is HIGH', () => {
    assert.deepEqual(classify('dave@acmeplumbing.com', 'acmeplumbing.com', sets),
      { kind: 'named', confidence: 'HIGH' });
  });
  test('own-domain is a SUFFIX match, so notacme.com is NOT own-domain', () => {
    assert.equal(classify('dave@notacmeplumbing.com', 'acmeplumbing.com', sets).confidence, 'LOW');
    assert.equal(classify('dave@mail.acmeplumbing.com', 'acmeplumbing.com', sets).confidence, 'HIGH');
  });
  test('no-reply is rejected however it is punctuated', () => {
    for (const l of ['noreply', 'no-reply', 'no.reply', 'no_reply']) {
      assert.equal(classify(`${l}@acme.com`, 'acme.com', sets).confidence, 'REJECT', l);
    }
  });
});

describe('noise stripping', () => {
  for (const [addr, want] of [
    ['logo@2x.png', true], ['icon@3x.jpg', true],
    ['hero.jpg@acme.com', true], ['x@acme.png', true],
    ['a@sentry.io', true], ['a@wixpress.com', true], ['a@squarespace.com', true],
    ['test@acme.com', true], ['123@acme.com', true], ['a@acme.com', true],
    ['dave@acmeplumbing.com', false], ['info@acmeplumbing.com', false],
  ]) test(`${addr} -> noise=${want}`, () => assert.equal(isNoise(addr, sets), want));

  test('squarespace/wixpress reject the ADDRESS, not the vendor', () => {
    // They are noise domains, not blocked domains. A contractor hosting on
    // Squarespace is a real contractor; only a scraped @squarespace.com
    // address is junk.
    assert.ok(!S.blocked_domains.includes('squarespace.com'));
    assert.ok(S.noise_domains.includes('squarespace.com'));
  });
});

describe('evaluateAddress end to end', () => {
  const site = 'acmeplumbing.com';
  test('accepts a role address by default and grades it MEDIUM', () => {
    const r = evaluateAddress('Info@AcmePlumbing.com', site, sets);
    assert.equal(r.email.confidence, 'MEDIUM');
    assert.equal(r.email.address, 'info@acmeplumbing.com');
  });
  test('strict mode discards role addresses, with a reason', () => {
    const r = evaluateAddress('info@acmeplumbing.com', site, sets, { strictNamed: true });
    assert.equal(r.email, null);
    assert.match(r.reason, /shared inbox/);
  });
  test('allowFree=false discards gmail, with a reason', () => {
    const r = evaluateAddress('dave@gmail.com', site, sets, { allowFree: false });
    assert.equal(r.email, null);
    assert.match(r.reason, /free provider/);
  });
  test('disposable domains are rejected', () => {
    assert.match(evaluateAddress('dave@mailinator.com', site, sets).reason, /disposable/);
  });

  test('rejection PRECEDENCE: noise is checked before disposable', () => {
    // 'a@mailinator.com' is both a one-character local (noise) and a
    // disposable domain. v3 checks is_noise() first, so the reported reason is
    // noise. The counter is what you read when a search under-delivers, so the
    // precedence has to be the same on both sides or the diagnosis differs.
    assert.match(evaluateAddress('a@mailinator.com', site, sets).reason, /noise/);
    assert.match(evaluateAddress('dave@mailinator.com', site, sets).reason, /disposable/);
  });
  test('send-only mailboxes are always rejected', () => {
    assert.match(evaluateAddress('postmaster@acmeplumbing.com', site, sets).reason,
      /send-only/);
  });
});

describe('extraction from HTML', () => {
  test('finds mailto: hrefs and bare page text, deduped and lowercased', () => {
    const html = `
      <a href="mailto:Dave@AcmePlumbing.com">Email Dave</a>
      <p>or reach us at INFO@acmeplumbing.com</p>
      <img src="logo@2x.png"> <link href="style.css">
      <a href="mailto:dave@acmeplumbing.com">dup</a>`;
    const got = extractAddresses(html);
    assert.ok(got.has('dave@acmeplumbing.com'));
    assert.ok(got.has('info@acmeplumbing.com'));
    assert.equal([...got].filter((a) => a.startsWith('dave@')).length, 1, 'deduped');
  });

  test('a percent-encoded mailto is decoded, not stored raw', () => {
    // This is the live bug: `%` is legal in a local part, so it is in the
    // extraction regex, so `mailto:%20info@...` was recorded verbatim and
    // appeared on the contractor table as an address nobody can send to.
    const html = `<a href="mailto:%20info@fastglass247.com.au">Email us</a>`;
    const got = extractAddresses(html);
    assert.ok(got.has('info@fastglass247.com.au'), 'the real address');
    assert.ok(!got.has('%20info@fastglass247.com.au'), 'and not the broken one');
  });

  test('a bare % inside a local part is left exactly as found', () => {
    // decodeURIComponent throws on a lone %, and `%zz` is not an escape. We
    // keep what the site published and let syntaxOk and MX decide — this is
    // the guard that stops the repair from rewriting real addresses.
    for (const raw of ['od%d@acme.com', 'a%zzb@acme.com']) {
      const got = extractAddresses(`contact ${raw} today`);
      assert.ok(got.has(raw), raw);
    }
  });

  test('the junk it picks up is removed by evaluate, not by the regex', () => {
    const html = `<img src="hero@2x.png"> a@sentry.io test@example.com`;
    const kept = [...extractAddresses(html)]
      .map((a) => evaluateAddress(a, 'acme.com', sets))
      .filter((r) => r.email);
    assert.equal(kept.length, 0, 'all three are noise');
  });
});

describe('ranking agrees with the SQL', () => {
  test('rankScore matches migration 011 email_rank()', () => {
    assert.equal(rankScore('named', 'HIGH'), 100);
    assert.equal(rankScore('role', 'MEDIUM'), 90);
    assert.equal(rankScore('named', 'LOW'), 50);
    assert.equal(rankScore('role', 'LOW'), 40);
    assert.equal(rankScore('free', 'LOW'), 30);
  });
  test('sorting puts HIGH first, then MEDIUM, then LOW', () => {
    const list = [
      { address: 'c', kind: 'free', confidence: 'LOW' },
      { address: 'a', kind: 'named', confidence: 'HIGH' },
      { address: 'b', kind: 'role', confidence: 'MEDIUM' },
    ];
    assert.deepEqual(list.sort(byConfidence).map((e) => e.address), ['a', 'b', 'c']);
  });
});

describe('rejection reasons collapse to a stable code', () => {
  test('the value is stripped, so the counter does not fragment', async () => {
    const { reasonCode } = await import('../dist/worker/filters.js');
    for (const [raw, want] of [
      ['24 reviews', 'reviews'], ['1 reviews', 'reviews'], ['0 reviews', 'reviews'],
      ['rating 3.9', 'rating'], ['rating none', 'rating'],
      ['out of state (ND)', 'out of state'],
      ['lead-gen directory', 'lead-gen directory'], ['no name', 'no name'],
    ]) assert.equal(reasonCode(raw), want, raw);
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { safeNum, isBadNum, envCount } from '../dist/lib/num.js';

/**
 * The cases that cost a day.
 *
 * On 28 Nov the crawler read 1,100 sites, found nothing, and reported
 * success, because `CRAWL_TIMEOUT_MS=12000        # CLI fetch(timeout=12)`
 * reached Number() with the comment attached. Every one of these is a real
 * value that was, or could have been, in that file.
 *
 * No database, no network: this is a pure function and the suite should be
 * able to say it is correct in a millisecond.
 */

test('configuration numbers', async (t) => {

  await t.test('the value that actually broke it', () => {
    // systemd keeps a trailing comment as part of the value.
    assert.equal(safeNum('12000        # CLI fetch(timeout=12)', 15000), 15000);
    assert.equal(safeNum('20          # >50 needs t4g.large', 20), 20,
      'falls back to the default, which here happens to match');
    assert.equal(isBadNum('12000  # comment'), true);
  });

  await t.test('NaN does not survive, which `??` would have allowed', () => {
    assert.equal(safeNum(NaN, 150), 150);
    assert.equal(safeNum(Number('nope'), 150), 150);
    // The bug in one line: ?? passes NaN straight through.
    assert.ok(Number.isNaN(NaN ?? 150), 'this is why ?? was not enough');
  });

  await t.test('absent is ordinary and silent', () => {
    assert.equal(safeNum(undefined, 150), 150);
    assert.equal(safeNum(null, 150), 150);
    assert.equal(safeNum('', 150), 150);
    assert.equal(isBadNum(undefined), false, 'unset is not a mistake');
    assert.equal(isBadNum(''), false);
  });

  await t.test('present and wrong is a mistake', () => {
    assert.equal(isBadNum('abc'), true);
    assert.equal(isBadNum('0'), true, 'zero sites per batch is not a batch');
    assert.equal(isBadNum('-5'), true);
    assert.equal(isBadNum(Infinity), true);
  });

  await t.test('good values pass through', () => {
    assert.equal(safeNum('12000', 15000), 12000);
    assert.equal(safeNum(120, 150), 120);
    assert.equal(safeNum(' 20 ', 20), 20, 'whitespace is trimmed');
    assert.equal(safeNum('150.7', 1), 150, 'floored, not rounded');
  });

  await t.test('zero is allowed where zero means something', () => {
    // A host delay of 0 is a real setting; a batch size of 0 is not.
    assert.equal(safeNum('0', 1000, 0), 0);
    assert.equal(safeNum('0', 1000, 1), 1000);
    assert.equal(isBadNum('0', 0), false);
    assert.equal(isBadNum('0', 1), true);
  });

  await t.test('envCount reads the environment and warns', () => {
    const KEY = 'VS_NUM_TEST_VALUE';
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (m) => warnings.push(String(m));

    try {
      process.env[KEY] = '12000        # a comment systemd kept';
      assert.equal(envCount(KEY, 15000), 15000, 'falls back');
      assert.equal(warnings.length, 1, 'and says so');
      assert.match(warnings[0], new RegExp(KEY));

      warnings.length = 0;
      process.env[KEY] = '12000';
      assert.equal(envCount(KEY, 15000), 12000);
      assert.equal(warnings.length, 0, 'a good value is silent');

      warnings.length = 0;
      delete process.env[KEY];
      assert.equal(envCount(KEY, 15000), 15000);
      assert.equal(warnings.length, 0, 'an absent value is silent');
    } finally {
      console.warn = realWarn;
      delete process.env[KEY];
    }
  });
});

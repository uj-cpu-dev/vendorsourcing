/**
 * The sweep, end to end, against a fake Places API.
 *
 * The fake counts every call, so the budget invariants are provable rather
 * than asserted: this is the difference between "we intend not to overspend"
 * and "overspending is impossible".
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.mjs';

let h, runSweep, withOwner;
const ORG = '11111111-1111-1111-1111-111111111111';

/** Records every request so we can assert exact call counts. */
function fakePlaces({ perPage = 3, pages = 1, fail = null } = {}) {
  const calls = [];
  const fn = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ query: body.textQuery, pageToken: body.pageToken ?? null });
    if (fail) return { status: fail.status, ok: false,
      json: async () => ({ error: { message: fail.message } }),
      text: async () => fail.message };
    const idx = calls.length;
    const page = body.pageToken ? Number(body.pageToken.replace('p', '')) : 1;
    const places = Array.from({ length: perPage }, (_, i) => ({
      id: `pl-${body.textQuery.slice(0, 6)}-${page}-${i}`,
      displayName: { text: `Vendor ${idx}-${i}` },
      formattedAddress: `${i} Main St, Moorhead, MN 5656${i}, USA`,
      addressComponents: [{ shortText: 'MN', types: ['administrative_area_level_1'] }],
      nationalPhoneNumber: '(555) 000-0000',
      websiteUri: `https://vendor-${idx}-${i}.example.com`,
      rating: 4.8, userRatingCount: 120,
    }));
    return { status: 200, ok: true,
      json: async () => ({ places, ...(page < pages ? { nextPageToken: `p${page + 1}` } : {}) }) };
  };
  fn.calls = calls;
  return fn;
}

async function seedCoverage(db, towns = 2, trades = 2) {
  const TRADES = ['plumber', 'roofer', 'hvac'].slice(0, trades);
  const TOWNS = [
    ['Moorhead', 'MN', 46.8657, -96.7420, 100],
    ['Fargo',    'ND', 46.8955, -96.8100,  90],
  ].slice(0, towns);

  // NOTE: no LIMIT on a VALUES insert. `insert ... values (...) limit 1` makes
  // it a query expression, so a quoted uuid is typed text instead of being
  // inferred from the column, and Postgres rejects it.
  const townRows = TOWNS.map(([c, st, lat, lng, pri]) =>
    `('${ORG}','${c}','${st}','{MN,ND}',${lat},${lng},${pri},'radius')`).join(',');
  const tradeRows = TRADES.map((l) => `('${l}')`).join(',');

  await db.exec(`
    delete from crawl_queue; delete from job_town_trades; delete from vendor_emails;
    delete from vendors; delete from search_jobs;
    delete from town_trades; delete from towns; delete from trades where org_id is null;
    delete from api_usage;
    insert into zip_codes (zip, city, state_code, lat, lng) values
      ('56560','Moorhead','MN',46.8657,-96.7420),
      ('58102','Fargo','ND',46.8955,-96.8100)
      on conflict (country, zip) do nothing;
    insert into trades (org_id, label, query_templates)
    select null, l, array['{trade} in {city}','residential {trade} near {city}',
      '{trade} contractor {city}','emergency {trade} {city}','local {trade} company {city}',
      'licensed {trade} {city}','{trade} repair service {city}']
    from (values ${tradeRows}) t(l);
    insert into towns (org_id, city, state_code, allowed_states, lat, lng, priority, source)
    values ${townRows};
    select sync_town_trades('${ORG}');
  `);
}

async function setBudget(db, n) {
  await db.exec(`insert into settings (org_id,key,value)
    values ('${ORG}','monthly_query_budget','${n}')
    on conflict (org_id,key) do update set value = excluded.value`);
}

before(async () => {
  h = await startHarness();
  process.env.GOOGLE_PLACES_API_KEY = 'test-key';
  ({ runSweep } = await import('../dist/worker/sweep.js'));
  ({ withOwner } = await import('../dist/lib/db.js'));
});
after(async () => { await h.stop(); });

describe('budget is a hard ceiling, not a guideline', () => {
  test('never issues more calls than the monthly allowance', async () => {
    await seedCoverage(h.db, 2, 3);          // 2 towns x 3 trades = 6 town-trades
    await setBudget(h.db, 7);

    const places = fakePlaces();
    const r = await runSweep({ orgId: ORG, templates: 2, maxPages: 1, fetchFn: places });

    assert.ok(places.calls.length <= 7,
      `issued ${places.calls.length} Google calls against a budget of 7`);
    assert.equal(r.queriesSpent, places.calls.length,
      'reported spend must equal actual calls');
    assert.equal(r.townTrades, 3, '7 budget / 2 templates = 3 whole town-trades');
  });

  test('a second sweep in the same month gets nothing when exhausted', async () => {
    const places = fakePlaces();
    const r = await runSweep({ orgId: ORG, templates: 2, maxPages: 1, fetchFn: places });
    assert.equal(places.calls.length, 0, 'must not call Google at all');
    assert.match(r.stoppedBecause, /budget exhausted/);
  });

  test('the ledger matches what was actually spent', async () => {
    const u = await withOwner((c) => c.query(
      `select queries_used from api_usage where org_id=$1 and
       year_month = to_char(now(),'YYYY-MM')`, [ORG]));
    assert.equal(u.rows[0].queries_used, 6, 'reserved 6, spent 6');
  });
});

describe('pagination costs what it costs', () => {
  test('3 pages triples the calls for the same town-trade', async () => {
    await seedCoverage(h.db, 1, 1);
    await setBudget(h.db, 30);
    const places = fakePlaces({ pages: 3 });
    await runSweep({ orgId: ORG, templates: 2, maxPages: 3, fetchFn: places });
    assert.equal(places.calls.length, 6, '2 templates x 3 pages');
    assert.equal(places.calls.filter((c) => c.pageToken).length, 4, '2 follow-up pages each');
  });
});

describe('never re-searches a town-trade', () => {
  test('a completed town-trade is not claimed again', async () => {
    await seedCoverage(h.db, 1, 1);
    await setBudget(h.db, 100);
    const first = fakePlaces();
    const a = await runSweep({ orgId: ORG, templates: 7, maxPages: 1, fetchFn: first });
    assert.equal(a.townTrades, 1);

    // 7 of 7 templates run -> status 'done', not 'deferred'
    const st = await withOwner((c) => c.query('select status, templates_used from town_trades'));
    assert.equal(st.rows[0].status, 'done');

    const second = fakePlaces();
    const b = await runSweep({ orgId: ORG, templates: 7, maxPages: 1, fetchFn: second });
    assert.equal(second.calls.length, 0, 'Google must not be charged twice for the same results');
    assert.match(b.stoppedBecause, /no pending/);
  });

  test('a shallow pass leaves the row deferred for later deepening', async () => {
    await seedCoverage(h.db, 1, 1);
    await setBudget(h.db, 100);
    await runSweep({ orgId: ORG, templates: 2, maxPages: 1, fetchFn: fakePlaces() });
    const st = await withOwner((c) => c.query('select status, templates_used from town_trades'));
    assert.equal(st.rows[0].status, 'deferred');
    assert.equal(st.rows[0].templates_used, 2);
  });
});

describe('results land correctly', () => {
  test('vendors are upserted, not duplicated, and crawls are queued once per domain', async () => {
    await seedCoverage(h.db, 1, 1);
    await setBudget(h.db, 100);
    const r = await runSweep({ orgId: ORG, templates: 2, maxPages: 1, fetchFn: fakePlaces() });

    const v = await withOwner((c) => c.query(
      'select count(*)::int n, count(distinct google_place_id)::int d from vendors'));
    assert.equal(v.rows[0].n, v.rows[0].d, 'no duplicate place_ids');
    assert.equal(v.rows[0].n, r.vendorsSaved);

    const q = await withOwner((c) => c.query(
      'select count(*)::int n, count(distinct host)::int d from crawl_queue'));
    assert.equal(q.rows[0].n, q.rows[0].d, 'one crawl per domain');

    const town = await withOwner((c) => c.query(
      `select v.town_id, v.trade_id, v.state from vendors v limit 1`));
    assert.ok(town.rows[0].town_id && town.rows[0].trade_id, 'vendor linked to town and trade');
    assert.equal(town.rows[0].state, 'MN');
  });

  test('rejections are recorded on the job with reasons', async () => {
    await seedCoverage(h.db, 1, 1);
    await setBudget(h.db, 100);
    // Everything below the review floor.
    const thin = fakePlaces();
    const orig = thin;
    const lowQuality = async (u, i) => {
      const res = await orig(u, i);
      const body = await res.json();
      for (const p of body.places) p.userRatingCount = 2;
      return { status: 200, ok: true, json: async () => body };
    };
    lowQuality.calls = orig.calls;
    const r = await runSweep({ orgId: ORG, templates: 2, maxPages: 1, fetchFn: lowQuality });

    assert.equal(r.vendorsSaved, 0);
    assert.ok(Object.keys(r.rejections).some((k) => /reviews/.test(k)),
      `expected a reviews rejection, got ${JSON.stringify(r.rejections)}`);

    const job = await withOwner((c) => c.query(
      'select rejections from search_jobs order by created_at desc limit 1'));
    assert.ok(Object.keys(job.rows[0].rejections).length > 0,
      'the reason must be persisted on the job, not just returned');
  });
});

describe('a misconfigured key fails the job loudly', () => {
  test('403 is fatal, decoded, and stored — not retried', async () => {
    await seedCoverage(h.db, 2, 2);
    await setBudget(h.db, 100);
    const denied = fakePlaces({ fail: { status: 403,
      message: 'Requests to this API places.googleapis.com method are blocked.' } });
    const r = await runSweep({ orgId: ORG, templates: 2, maxPages: 1, fetchFn: denied });

    assert.match(r.stoppedBecause, /Places API \(New\)/,
      'the error must explain which checkbox is wrong');
    assert.equal(denied.calls.length, 1, 'a config error must not be retried across town-trades');

    const job = await withOwner((c) => c.query(
      `select status, error from search_jobs order by created_at desc limit 1`));
    assert.equal(job.rows[0].status, 'failed');
    assert.match(job.rows[0].error, /API restrictions/);
  });
});

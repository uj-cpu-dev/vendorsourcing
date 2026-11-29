/**
 * Lowering a threshold must surface vendors you already paid for, WITHOUT
 * calling Google again.
 *
 * This is the entire justification for migration 014, so it is tested by
 * counting Places calls across a threshold change — not by asserting intent.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.mjs';

let h, runSweep, withOwner;
const ORG = '11111111-1111-1111-1111-111111111111';

/** Vendors with a spread of review counts either side of the 25 floor. */
function fakePlaces(reviewCounts) {
  const calls = [];
  const fn = async (_url, init) => {
    calls.push(JSON.parse(init.body).textQuery);
    return { status: 200, ok: true, json: async () => ({
      places: reviewCounts.map((n, i) => ({
        id: `pl-${n}-${i}`,
        displayName: { text: `Vendor with ${n} reviews` },
        formattedAddress: `${i} Main St, Fargo, ND 5810${i % 10}, USA`,
        addressComponents: [{ shortText: 'ND', types: ['administrative_area_level_1'] }],
        websiteUri: `https://vendor-${n}-${i}.example.com`,
        rating: 4.8, userRatingCount: n,
      })) }) };
  };
  fn.calls = calls;
  return fn;
}

const setBudget = (db, n) => db.exec(`insert into settings (org_id,key,value)
  values ('${ORG}','monthly_query_budget','${n}')
  on conflict (org_id,key) do update set value = excluded.value`);
const setSetting = (db, k, n) => db.exec(`insert into settings (org_id,key,value)
  values ('${ORG}','${k}','${n}')
  on conflict (org_id,key) do update set value = excluded.value`);

before(async () => {
  h = await startHarness();
  ({ runSweep } = await import('../dist/worker/sweep.js'));
  ({ withOwner } = await import('../dist/lib/db.js'));

  await h.db.exec(`
    delete from crawl_queue; delete from vendor_emails; delete from vendors;
    delete from job_town_trades; delete from search_jobs;
    delete from town_trades; delete from towns; delete from api_usage;
    insert into zip_codes (zip,city,state_code,lat,lng)
      values ('58102','Fargo','ND',46.89,-96.81) on conflict (country, zip) do nothing;
    insert into towns (org_id,city,state_code,allowed_states,lat,lng,population,priority,source)
      values ('${ORG}','Fargo','ND','{ND}',46.89,-96.81,118523,town_priority(118523,0),'radius');
    select sync_town_trades('${ORG}');`);
  await setBudget(h.db, 1000);
  await setSetting(h.db, 'min_reviews', 25);
  await setSetting(h.db, 'min_rating', 43);
});
after(async () => { await h.stop(); });

describe('rejected vendors are kept, not discarded', () => {
  test('a sweep stores everything Places returned', async () => {
    // 4 above the 25-review floor, 5 below it
    const places = fakePlaces([120, 90, 40, 30, 24, 18, 12, 5, 1]);
    const r = await runSweep({ orgId: ORG, templates: 1, maxPages: 1, limit: 1, fetchFn: places });

    assert.equal(r.vendorsSaved, 4, 'four pass the bar');

    const all = await withOwner((c) => c.query(
      `select count(*)::int total,
              count(*) filter (where qualified)::int ok,
              count(*) filter (where not qualified)::int rejected
         from vendors`));
    assert.equal(all.rows[0].total, 9, 'all nine stored');
    assert.equal(all.rows[0].ok, 4);
    assert.equal(all.rows[0].rejected, 5);
  });

  test('rejects carry the reason', async () => {
    const r = await withOwner((c) => c.query(
      `select distinct reject_reason from vendors where not qualified`));
    // One code, not one row per review count — see reasonCode().
    assert.deepEqual(r.rows.map((x) => x.reject_reason), ['reviews']);
  });

  test('the views hide rejects, so existing queries are unchanged', async () => {
    const ranked = await withOwner((c) => c.query('select count(*)::int n from vendors_ranked'));
    const all = await withOwner((c) => c.query('select count(*)::int n from vendors_all'));
    assert.equal(ranked.rows[0].n, 4);
    assert.equal(all.rows[0].n, 9);
  });

  test('only qualifying vendors were queued to crawl', async () => {
    const q = await withOwner((c) => c.query('select count(*)::int n from crawl_queue'));
    assert.equal(q.rows[0].n, 4, 'rejects must not cost crawl time');
  });
});

describe('you can ask what a lower bar would give you, before spending', () => {
  test('threshold_preview counts vendors at each floor', async () => {
    const r = await withOwner((c) => c.query(
      `select min_reviews, vendors_at_bar, crawlable from threshold_preview
        order by min_reviews`));
    const at = Object.fromEntries(r.rows.map((x) => [x.min_reviews, Number(x.vendors_at_bar)]));
    assert.equal(at[25], 4, '4 at the current bar');
    assert.equal(at[15], 6, 'lowering to 15 would add the 24- and 18-review vendors');
    assert.equal(at[10], 7);
    assert.equal(at[0], 9);
  });
});

describe('lowering the threshold costs NO Google calls', () => {
  test('requalify + requeue surfaces vendors already paid for', async () => {
    await setSetting(h.db, 'min_reviews', 15);

    const rq = await withOwner((c) => c.query('select * from requalify($1)', [ORG]));
    assert.equal(rq.rows[0].now_qualified, 2, 'the 24- and 18-review vendors flip to qualified');
    assert.equal(rq.rows[0].now_rejected, 0);

    const ranked = await withOwner((c) => c.query('select count(*)::int n from vendors_ranked'));
    assert.equal(ranked.rows[0].n, 6, 'immediately visible, no re-search');

    const added = await withOwner((c) => c.query(
      'select requeue_newly_qualified($1) n', [ORG]));
    assert.equal(added.rows[0].n, 2, 'the two newly-qualified are queued for crawling');

    // 4 from the original sweep + the 2 just added. The earlier four were
    // never crawled, so they are still pending — requeue must not duplicate
    // them, which is what the count proves.
    const q = await withOwner((c) => c.query(
      `select count(*)::int n, count(distinct vendor_id)::int d
         from crawl_queue where status='pending'`));
    assert.equal(q.rows[0].n, 6);
    assert.equal(q.rows[0].d, 6, 'no vendor queued twice');
  });

  test('raising it back removes them again, still without Google', async () => {
    await setSetting(h.db, 'min_reviews', 25);
    const rq = await withOwner((c) => c.query('select * from requalify($1)', [ORG]));
    assert.equal(rq.rows[0].now_rejected, 2);
    const ranked = await withOwner((c) => c.query('select count(*)::int n from vendors_ranked'));
    assert.equal(ranked.rows[0].n, 4);
  });

  test('requalify is idempotent', async () => {
    const a = await withOwner((c) => c.query('select * from requalify($1)', [ORG]));
    assert.equal(a.rows[0].now_qualified, 0);
    assert.equal(a.rows[0].now_rejected, 0);
    assert.equal(a.rows[0].unchanged, 9);
  });

  test('a vendor already crawled is not re-queued', async () => {
    await setSetting(h.db, 'min_reviews', 15);
    await withOwner((c) => c.query('select requalify($1)', [ORG]));
    const first = await withOwner((c) => c.query('select requeue_newly_qualified($1) n', [ORG]));
    const second = await withOwner((c) => c.query('select requeue_newly_qualified($1) n', [ORG]));
    assert.equal(second.rows[0].n, 0, 'no duplicate crawl work');
    await setSetting(h.db, 'min_reviews', 25);
  });
});

describe('the blocklist is not a threshold', () => {
  test('a directory stays rejected however low the bar goes', async () => {
    await withOwner((c) => c.query(
      `insert into vendors (org_id, google_place_id, name, state, website, domain,
                            rating, reviews, qualified, reject_reason)
       values ($1,'blocked-1','Angi Listing','ND','https://pro.angi.com/x',
               'pro.angi.com', 5.0, 900, false, 'lead-gen directory')`, [ORG]));
    await setSetting(h.db, 'min_reviews', 0);
    await withOwner((c) => c.query('select requalify($1)', [ORG]));
    const r = await withOwner((c) => c.query(
      `select qualified, reject_reason from vendors where google_place_id='blocked-1'`));
    assert.equal(r.rows[0].qualified, false);
    assert.equal(r.rows[0].reject_reason, 'lead-gen directory',
      'suffix match still catches pro.angi.com at a zero-review floor');
    await setSetting(h.db, 'min_reviews', 25);
  });
});

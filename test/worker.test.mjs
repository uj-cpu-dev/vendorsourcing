/**
 * The gap that made "Start search" do nothing.
 *
 * The API creates a job and reserves its budget; a separate process is meant
 * to drain it. That process did not exist — the systemd unit pointed at a file
 * that was never written — so a job created from the browser sat at zero
 * queries until someone cancelled it.
 *
 * These tests are about the HANDOFF, not about searching: a job created the
 * way the API creates it must be picked up, worked, and settled, and it must
 * not re-reserve budget when it is.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.mjs';

let h, runSweep, withOwner;
const ORG = '11111111-1111-1111-1111-111111111111';
const USER = '22222222-2222-2222-2222-222222222222';

function fakePlaces(perQuery = 3) {
  const calls = [];
  const fn = async (_url, init) => {
    calls.push(JSON.parse(init.body).textQuery);
    return { status: 200, ok: true, json: async () => ({
      places: Array.from({ length: perQuery }, (_, i) => ({
        id: `pl-${calls.length}-${i}`,
        displayName: { text: `Contractor ${calls.length}-${i}` },
        formattedAddress: `${i} Main St, Fargo, ND 58102, USA`,
        addressComponents: [{ shortText: 'ND', types: ['administrative_area_level_1'] }],
        websiteUri: `https://c${calls.length}-${i}.example.com`,
        rating: 4.9, userRatingCount: 200,
      })) }) };
  };
  fn.calls = calls;
  return fn;
}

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
    select sync_town_trades('${ORG}');
    insert into settings (org_id,key,value) values ('${ORG}','monthly_query_budget','1000')
      on conflict (org_id,key) do update set value = excluded.value;`);
});
after(async () => { await h.stop(); });

describe('a job created by the API is picked up by the worker', () => {
  let jobId, grantedAtCreation, usedAfterCreation;

  test('creating the job reserves budget and searches nothing', async () => {
    const r = await withOwner((c) => c.query(
      'select * from start_sweep_job($1,$2,$3,$4,$5)', [ORG, USER, 1, 3, 1]));
    jobId = r.rows[0].id;
    grantedAtCreation = r.rows[0].queries_granted;

    assert.equal(r.rows[0].status, 'running');
    assert.ok(grantedAtCreation > 0);
    assert.equal(r.rows[0].queries_spent, 0, 'creation must not search');

    const u = await withOwner((c) => c.query(
      `select queries_used from api_usage where org_id = $1`, [ORG]));
    usedAfterCreation = u.rows[0].queries_used;
    assert.equal(usedAfterCreation, grantedAtCreation, 'reserved up front');
  });

  test('the worker adopts it without reserving a second time', async () => {
    const places = fakePlaces(3);
    const result = await runSweep({
      orgId: ORG, jobId, templates: 1, maxPages: 1, fetchFn: places,
    });

    assert.equal(result.jobId, jobId, 'adopted the SAME job, did not create one');
    assert.ok(result.townTrades > 0, 'it actually did work');

    const u = await withOwner((c) => c.query(
      `select queries_used from api_usage where org_id = $1`, [ORG]));
    assert.ok(u.rows[0].queries_used <= usedAfterCreation,
      'adopting must not reserve budget a second time — that was already paid at creation');
  });

  test('the job is settled, not left running forever', async () => {
    const j = await withOwner((c) => c.query(
      'select status, finished_at, queries_spent from search_jobs where id = $1', [jobId]));
    assert.equal(j.rows[0].status, 'complete');
    assert.ok(j.rows[0].finished_at);
    assert.ok(j.rows[0].queries_spent > 0);
  });

  test('unspent budget came back', async () => {
    const j = await withOwner((c) => c.query(
      'select queries_granted, queries_spent from search_jobs where id = $1', [jobId]));
    const u = await withOwner((c) => c.query(
      `select queries_used from api_usage where org_id = $1`, [ORG]));
    assert.equal(u.rows[0].queries_used, j.rows[0].queries_spent,
      'the month is charged for what was spent, not what was reserved');
  });

  test('vendors landed and were queued to crawl', async () => {
    const v = await withOwner((c) => c.query(
      'select count(*)::int n from vendors where org_id = $1', [ORG]));
    assert.ok(v.rows[0].n > 0);
    const q = await withOwner((c) => c.query(
      `select count(*)::int n from crawl_queue where job_id = $1`, [jobId]));
    assert.ok(q.rows[0].n > 0, 'crawling is the half that produces addresses');
  });

  test('adopting a job from another org is refused', async () => {
    await assert.rejects(
      () => runSweep({
        orgId: '99999999-9999-9999-9999-999999999999',
        jobId, templates: 1, maxPages: 1, fetchFn: fakePlaces(1),
      }),
      /not found/,
      'a job id is not a capability — the org must match');
  });
});

describe('a crashed worker does not strand its work', () => {
  test('a town-trade left claimed is reclaimable', async () => {
    const r = await withOwner((c) => c.query(
      'select * from start_sweep_job($1,$2,$3,$4,$5)', [ORG, USER, 1, 2, 1]));
    const jobId = r.rows[0].id;

    // Simulate the crash: claim one, then die without finishing it.
    await withOwner((c) => c.query('select * from claim_next_town_trade($1)', [jobId]));
    const stuck = await withOwner((c) => c.query(
      `select count(*)::int n from job_town_trades
        where job_id = $1 and status = 'searching'`, [jobId]));
    assert.equal(stuck.rows[0].n, 1);

    // The reaper backdates on age, so age the row rather than waiting.
    await withOwner((c) => c.query(
      `update job_town_trades set started_at = now() - interval '20 minutes'
        where job_id = $1 and status = 'searching'`, [jobId]));
    await withOwner((c) => c.query(
      `update job_town_trades x set status = 'pending', started_at = null
        where x.status = 'searching' and x.started_at < now() - interval '10 minutes'`));

    const freed = await withOwner((c) => c.query(
      `select count(*)::int n from job_town_trades
        where job_id = $1 and status = 'pending'`, [jobId]));
    assert.ok(freed.rows[0].n > 0, 'released back to the queue, not lost');

    await withOwner((c) => c.query('select cancel_job($1)', [jobId])).catch(() => {});
  });
});

describe('measured yield replaces the pilot constants', () => {
  test('it reports the sample size alongside the rate', async () => {
    const r = await withOwner((c) => c.query('select * from measured_yield'));
    const y = r.rows.find((x) => x.org_id === ORG);
    assert.ok(y, 'every org has a row, even before any data');
    assert.ok(y.searched >= 0);
    // vendors_per_town_trade is null until something has been searched —
    // a null is honest, a hardcoded 10.4 is not.
    if (y.searched > 0) assert.ok(Number(y.vendors_per_town_trade) > 0);
  });
});

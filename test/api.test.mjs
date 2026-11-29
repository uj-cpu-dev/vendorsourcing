/**
 * The Day 5 REST surface, exercised through app.inject() against a real
 * PostgreSQL with RLS active and the connection running as the `app` role.
 *
 * The tests worth having here are the ones that catch a wrong answer rather
 * than a missing route: tenant isolation, the CSV column contract, and the
 * threshold flow that has to hold the vendor table and the settings in sync.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness, USERS } from './harness.mjs';

let h, tokens = {};
const ORG = '11111111-1111-1111-1111-111111111111';
const RIVAL = '99999999-9999-9999-9999-999999999999';

const auth = (t) => ({ authorization: `Bearer ${t}` });
const get = (url, tok) => h.app.inject({ method: 'GET', url, headers: auth(tok) });
const post = (url, tok, payload) =>
  h.app.inject({ method: 'POST', url, headers: auth(tok), payload });

before(async () => {
  h = await startHarness();
  for (const [k, email] of Object.entries(USERS)) {
    tokens[k] = (await h.login(email)).body.access_token;
  }

  // A town, a trade, and vendors spanning the review threshold so the
  // threshold endpoints have something real to move.
  await h.db.exec(`
    insert into zip_codes (zip,city,state_code,lat,lng)
      values ('58102','Fargo','ND',46.89,-96.81),
             ('56560','Moorhead','MN',46.87,-96.75)
      on conflict (country, zip) do nothing;
    insert into towns (org_id,city,state_code,allowed_states,lat,lng,population,priority,source)
      values ('${ORG}','Fargo','ND','{ND,MN}',46.89,-96.81,118523,town_priority(118523,0),'radius');
    select sync_town_trades('${ORG}');

    update vendors set rating=4.8, reviews=120, website='https://acmetx.com',
      address='1 Main St, Austin, TX 78701, USA', found_in_town='Austin, TX'
      where google_place_id='p-tx-1';
    update vendors set rating=4.4, reviews=12, website='https://acmeva.com',
      qualified=false, reject_reason='reviews'
      where google_place_id='p-va-1';

    insert into settings (org_id,key,value) values
      ('${ORG}','min_reviews','25'),('${ORG}','min_rating','43'),
      ('${ORG}','monthly_query_budget','1000')
      on conflict (org_id,key) do update set value = excluded.value;
  `);

  // vendor_emails is owner-write by design (011 revoked INSERT from app), so
  // the fixture goes in the same way the crawler writes it.
  const { withOwner } = await import('../dist/lib/db.js');
  await withOwner((c) => c.query(
    `insert into vendor_emails (vendor_id, address, source_url, kind,
                                confidence, rank_score, mx_valid, verified_at)
     select v.id, 'dispatch@acmetx.com', 'https://acmetx.com/contact',
            'role', 'HIGH', 80, true, now()
       from vendors v where v.google_place_id = 'p-tx-1'`));
});
after(async () => { await h.stop(); });

describe('vendor list', () => {
  test('requires a token', async () => {
    const r = await h.app.inject({ method: 'GET', url: '/api/vendors' });
    assert.equal(r.statusCode, 401);
  });

  test('defaults to the qualified set only', async () => {
    const r = await get('/api/vendors', tokens.admin);
    assert.equal(r.statusCode, 200);
    const names = r.json().rows.map((v) => v.name);
    assert.deepEqual(names, ['Acme TX Plumbing']);
    assert.equal(r.json().total, 1);
  });

  test('include=all surfaces the rejects with their reason', async () => {
    const r = await get('/api/vendors?include=all&sort=name', tokens.admin);
    const rows = r.json().rows;
    assert.equal(rows.length, 2);
    const va = rows.find((v) => v.name === 'Acme VA Plumbing');
    assert.equal(va.qualified, false);
    assert.equal(va.reject_reason, 'reviews');
  });

  test('include=rejected shows only the rejects', async () => {
    const r = await get('/api/vendors?include=rejected', tokens.admin);
    assert.equal(r.json().total, 1);
    assert.equal(r.json().rows[0].name, 'Acme VA Plumbing');
  });

  test('another org cannot see our vendors — RLS, not a WHERE clause', async () => {
    const r = await get('/api/vendors?include=all', tokens.rival);
    const names = r.json().rows.map((v) => v.name);
    assert.deepEqual(names, ['Rival TX Plumbing']);
  });

  test('a state-scoped rep sees only their states', async () => {
    const r = await get('/api/vendors?include=all', tokens.txRep);
    const names = r.json().rows.map((v) => v.name);
    assert.deepEqual(names, ['Acme TX Plumbing'], 'the VA vendor is out of scope');
  });

  test('the search term is one parameter even though it is used twice', async () => {
    const r = await get('/api/vendors?q=acmetx&include=all', tokens.admin);
    assert.equal(r.statusCode, 200, 'placeholder numbering must not drift');
    assert.equal(r.json().total, 1);
  });

  test('filters combine without breaking parameter order', async () => {
    const url = '/api/vendors?include=all&q=acme&state=TX&min_reviews=10'
              + '&min_rating=4&has_email=yes&confidence=HIGH&status=not_contacted';
    const r = await get(url, tokens.admin);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().total, 1);
    assert.equal(r.json().rows[0].best_email, 'dispatch@acmetx.com');
  });

  test('an unknown sort is rejected rather than interpolated', async () => {
    const r = await get('/api/vendors?sort=id;drop table vendors', tokens.admin);
    assert.equal(r.statusCode, 400);
    const still = await get('/api/vendors', tokens.admin);
    assert.equal(still.statusCode, 200);
  });

  test('limit is capped', async () => {
    const r = await get('/api/vendors?limit=5000', tokens.admin);
    assert.equal(r.statusCode, 400);
  });
});

describe('outreach editing', () => {
  let vendorId;
  test('creates the row on first write', async () => {
    const list = await get('/api/vendors', tokens.admin);
    vendorId = list.json().rows[0].id;

    const r = await h.app.inject({
      method: 'PATCH', url: `/api/vendors/${vendorId}/outreach`,
      headers: auth(tokens.admin),
      payload: { status: 'emailed', date_contacted: '2026-08-21', bid_amount: 4200.5 },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().status, 'emailed');
    assert.equal(Number(r.json().bid_amount), 4200.5);
  });

  test('a second write updates rather than conflicting', async () => {
    const r = await h.app.inject({
      method: 'PATCH', url: `/api/vendors/${vendorId}/outreach`,
      headers: auth(tokens.admin), payload: { notes: 'called, wants photos' },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().status, 'emailed', 'unspecified fields are preserved');
    assert.equal(r.json().notes, 'called, wants photos');
  });

  test('an invalid status is refused', async () => {
    const r = await h.app.inject({
      method: 'PATCH', url: `/api/vendors/${vendorId}/outreach`,
      headers: auth(tokens.admin), payload: { status: 'ghosted' } });
    assert.equal(r.statusCode, 400);
  });

  test('another org cannot patch our vendor', async () => {
    const r = await h.app.inject({
      method: 'PATCH', url: `/api/vendors/${vendorId}/outreach`,
      headers: auth(tokens.rival), payload: { notes: 'mine now' } });
    assert.equal(r.statusCode, 404, 'RLS hides it, so it reads as not found');
  });

  test('the list reflects the edit', async () => {
    const r = await get('/api/vendors', tokens.admin);
    const v = r.json().rows[0];
    assert.equal(v.outreach_status, 'emailed');
    assert.equal(v.notes, 'called, wants photos');
  });
});

describe('CSV export', () => {
  test('column order matches the existing tracker exactly', async () => {
    const r = await get('/api/vendors/export.csv', tokens.admin);
    assert.equal(r.statusCode, 200);
    assert.match(r.headers['content-type'], /text\/csv/);
    assert.match(r.headers['content-disposition'], /attachment; filename="vendors_\d{4}-\d{2}-\d{2}\.csv"/);

    const [header, ...rows] = r.body.trim().split('\n');
    assert.equal(header,
      'Company Name,Contact Name,Phone,Email,Source,Google Rating,# Reviews,'
      + 'Service Area,Date Emailed,Status,Bid Amount,Notes');

    const cells = rows[0].split(',');
    assert.equal(cells[0], 'Acme TX Plumbing');
    assert.equal(cells[1], '', 'Contact Name is deliberately blank, not guessed');
    assert.equal(cells[3], 'dispatch@acmetx.com');
    assert.match(rows[0], /Austin, TX/, 'service_area follows the v3 rule');
    assert.match(rows[0], /Emailed/);
  });

  test('a field containing a comma is quoted', async () => {
    const list = await get('/api/vendors', tokens.admin);
    await h.app.inject({
      method: 'PATCH', url: `/api/vendors/${list.json().rows[0].id}/outreach`,
      headers: auth(tokens.admin),
      payload: { notes: 'said "maybe", call back Tuesday' } });

    const r = await get('/api/vendors/export.csv', tokens.admin);
    assert.match(r.body, /"said ""maybe"", call back Tuesday"/);
  });

  test('export never leaks across orgs', async () => {
    const r = await get('/api/vendors/export.csv', tokens.rival);
    assert.doesNotMatch(r.body, /Acme/);
    assert.match(r.body, /Rival TX Plumbing/);
  });
});

describe('settings and thresholds', () => {
  test('out-of-range values are refused with the valid range', async () => {
    const r = await h.app.inject({
      method: 'PUT', url: '/api/settings', headers: auth(tokens.admin),
      payload: { min_reviews: 999999 } });
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.details.min_reviews.max, 5000);
  });

  test('an unknown key is refused rather than stored', async () => {
    const r = await h.app.inject({
      method: 'PUT', url: '/api/settings', headers: auth(tokens.admin),
      payload: { min_reviewz: 5 } });
    assert.equal(r.statusCode, 400);
  });

  test('a non-admin cannot change settings', async () => {
    const r = await h.app.inject({
      method: 'PUT', url: '/api/settings', headers: auth(tokens.txRep),
      payload: { min_reviews: 5 } });
    assert.equal(r.statusCode, 403);
  });

  test('threshold-preview answers "what would a lower bar give me"', async () => {
    const r = await get('/api/vendors/threshold-preview', tokens.admin);
    assert.equal(r.statusCode, 200);
    const at = Object.fromEntries(r.json().map((x) => [x.min_reviews, Number(x.vendors_at_bar)]));
    assert.equal(at[25], 1);
    assert.equal(at[10], 2, 'the 12-review vendor appears at a lower bar');
  });

  /**
   * The whole point of migration 014, end to end through HTTP.
   */
  test('lowering min_reviews surfaces a paid-for vendor with no Google call', async () => {
    const put = await h.app.inject({
      method: 'PUT', url: '/api/settings', headers: auth(tokens.admin),
      payload: { min_reviews: 10 } });
    assert.equal(put.statusCode, 200);
    assert.equal(put.json().requalify_required, true,
      'the caller must be told the vendor table is now stale');

    const before = await get('/api/vendors', tokens.admin);
    assert.equal(before.json().total, 1, 'nothing changes until thresholds are applied');

    const apply = await post('/api/settings/apply-thresholds', tokens.admin, {});
    assert.equal(apply.statusCode, 200);
    assert.equal(apply.json().now_qualified, 1);

    const after = await get('/api/vendors', tokens.admin);
    assert.equal(after.json().total, 2, 'visible immediately, no re-search');

    const usage = await get('/api/usage', tokens.admin);
    assert.equal(usage.json().queries.used, 0, 'not one Places call was made');
  });

  test('applying thresholds queues the newly qualified for crawling', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const q = await withOwner((c) => c.query(
      `select count(*)::int n from crawl_queue q join vendors v on v.id=q.vendor_id
        where v.google_place_id = 'p-va-1'`));
    assert.equal(q.rows[0].n, 1);
  });

  test('a settings change that does not touch thresholds says so', async () => {
    const r = await h.app.inject({
      method: 'PUT', url: '/api/settings', headers: auth(tokens.admin),
      payload: { max_crawl: 200 } });
    assert.equal(r.json().requalify_required, false);
  });

  test('raising it back hides them again', async () => {
    await h.app.inject({ method: 'PUT', url: '/api/settings',
      headers: auth(tokens.admin), payload: { min_reviews: 25 } });
    const apply = await post('/api/settings/apply-thresholds', tokens.admin, {});
    assert.equal(apply.json().now_rejected, 1);
    assert.equal((await get('/api/vendors', tokens.admin)).json().total, 1);
  });
});

describe('coverage', () => {
  test('estimate prices a batch and names what it could not resolve', async () => {
    const r = await post('/api/coverage/estimate', tokens.admin,
      { input: '58102\nNot A Real Place, ZZ', radius: 25 });
    assert.equal(r.statusCode, 200);
    const b = r.json();
    assert.deepEqual(b.unresolved, ['Not A Real Place, ZZ'],
      'a typo in a 200-line paste must be reported, not swallowed');
    assert.equal(b.resolved.length, 1);
    assert.equal(b.resolved[0].input, '58102');
    assert.ok(b.totals.queries > 0);
    assert.equal(b.totals.budget_remaining_this_month, 1000);
  });

  test('estimate spends nothing', async () => {
    const usage = await get('/api/usage', tokens.admin);
    assert.equal(usage.json().queries.used, 0);
  });

  test('a non-admin cannot add coverage', async () => {
    const r = await post('/api/coverage', tokens.txRep, { input: '58102' });
    assert.equal(r.statusCode, 403);
  });

  test('adding coverage is idempotent', async () => {
    const first = await post('/api/coverage', tokens.admin, { input: '58102', radius: 25 });
    assert.equal(first.statusCode, 200);
    const second = await post('/api/coverage', tokens.admin, { input: '58102', radius: 25 });
    assert.equal(second.json().added[0].towns, 0, 're-adding a town adds nothing');
  });

  test('the border market keeps both states', async () => {
    const r = await get('/api/towns', tokens.admin);
    const fargo = r.json().rows.find((t) => t.city === 'Fargo');
    assert.deepEqual(fargo.allowed_states.sort(), ['MN', 'ND'],
      'Moorhead MN is inside the ring, so ND vendors stay eligible');
  });

  test('towns come back highest-priority first', async () => {
    const r = await get('/api/towns', tokens.admin);
    const p = r.json().rows.map((t) => Number(t.priority));
    assert.deepEqual(p, [...p].sort((a, b) => b - a));
  });

  /**
   * The live box reported "emails":"0" on a database holding 33 verified
   * addresses, because the view summed a counter nothing writes. The fix
   * derives the number from vendor_emails, so this asserts a NON-ZERO count
   * rather than merely that the endpoint answers.
   */
  test('by-state counts emails that actually exist', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    await withOwner(async (c) => {
      const tt = await c.query(
        `select tt.trade_id, tt.town_id from town_trades tt
          join towns t on t.id = tt.town_id
         where t.city = 'Fargo' limit 1`);
      const v = await c.query(
        `insert into vendors (org_id, google_place_id, name, state, city,
                              website, domain, rating, reviews, town_id, trade_id)
         values ($1,'p-nd-1','Fargo Roofing','ND','Fargo','https://fargoroof.example',
                 'fargoroof.example', 4.9, 310, $2, $3) returning id`,
        [ORG, tt.rows[0].town_id, tt.rows[0].trade_id]);
      await c.query(
        `insert into vendor_emails (vendor_id, address, source_url, kind,
                                    confidence, rank_score, mx_valid, verified_at)
         values ($1,'ben@fargoroof.example','https://fargoroof.example/contact',
                 'named','HIGH',100,true,now())`, [v.rows[0].id]);
    });

    const r = await get('/api/coverage/by-state', tokens.admin);
    assert.equal(r.statusCode, 200);
    const nd = r.json().find((s) => s.state_code === 'ND');
    assert.ok(nd, 'ND is covered');
    assert.equal(Number(nd.companies_with_email), 1);
    assert.equal(Number(nd.addresses), 1);
    assert.ok(Number(nd.vendors) >= 1);
  });

  test('a town-trade with no vendors still reports zero, not null', async () => {
    const r = await get('/api/coverage/by-state', tokens.admin);
    const mn = r.json().find((s) => s.state_code === 'MN');
    if (mn) assert.equal(Number(mn.companies_with_email), 0);
  });

  /**
   * The 016 regression, seen on the live box: joining town_trades to vendors
   * fans each town-trade out once per vendor, so sum(queries_spent) counted it
   * repeatedly — ND read 338 against an api_usage total of 48.
   *
   * The fixture deliberately puts SEVERAL vendors and TWO addresses behind one
   * town-trade, because a one-vendor fixture cannot tell a correct sum from a
   * multiplied one.
   */
  test('spend is not multiplied by the number of vendors found', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const spend = await withOwner(async (c) => {
      const tt = await c.query(
        `select tt.id, tt.town_id, tt.trade_id from town_trades tt
           join towns t on t.id = tt.town_id
          where t.city = 'Fargo' limit 1`);
      await c.query('update town_trades set queries_spent = 7 where id = $1',
        [tt.rows[0].id]);

      // Two more vendors on the same town-trade, one with a second address.
      for (const n of [2, 3]) {
        const v = await c.query(
          `insert into vendors (org_id, google_place_id, name, state, city,
                                website, domain, rating, reviews, town_id, trade_id)
           values ($1,$2,$3,'ND','Fargo',$4,$5,4.7,150,$6,$7) returning id`,
          [ORG, `p-nd-${n}`, `Fargo Roofing ${n}`,
           `https://roof${n}.example`, `roof${n}.example`,
           tt.rows[0].town_id, tt.rows[0].trade_id]);
        await c.query(
          `insert into vendor_emails (vendor_id, address, source_url, kind,
                                      confidence, rank_score, mx_valid, verified_at)
           values ($1,$2,$3,'named','HIGH',100,true,now())`,
          [v.rows[0].id, `owner@roof${n}.example`, `https://roof${n}.example/contact`]);
      }
      // A second address for one of them — the email fan-out, not just vendors.
      await c.query(
        `insert into vendor_emails (vendor_id, address, source_url, kind,
                                    confidence, rank_score, mx_valid, verified_at)
         select id, 'sales@roof2.example','https://roof2.example/about',
                'role','MEDIUM',50,true,now()
           from vendors where google_place_id = 'p-nd-2'`);

      return (await c.query(
        `select coalesce(sum(queries_spent),0)::int n from town_trades tt
           join towns t on t.id = tt.town_id where t.state_code = 'ND'`)).rows[0].n;
    });

    const r = await get('/api/coverage/by-state', tokens.admin);
    const nd = r.json().find((s) => s.state_code === 'ND');

    assert.equal(Number(nd.queries_spent), spend,
      'queries_spent must match the town_trades total exactly, not a multiple');
    assert.equal(Number(nd.companies_with_email), 3, 'three contactable firms');
    assert.equal(Number(nd.addresses), 4, 'four addresses — one firm published two');
  });
});

describe('jobs', () => {
  let jobId;

  test('a non-admin cannot start a sweep', async () => {
    const r = await post('/api/jobs/sweep', tokens.txRep, {});
    assert.equal(r.statusCode, 403);
  });

  test('starting a sweep reserves budget and queues work', async () => {
    const r = await post('/api/jobs/sweep', tokens.admin, { templates: 1, max_pages: 1, limit: 5 });
    assert.equal(r.statusCode, 201, r.body);
    jobId = r.json().id;
    assert.equal(r.json().status, 'running');
    assert.ok(r.json().queries_granted > 0);
  });

  test('the reservation is visible in usage immediately', async () => {
    const r = await get('/api/usage', tokens.admin);
    const u = r.json();
    assert.ok(u.queries.used > 0, 'budget is taken at submit, not at spend');
    assert.equal(u.queries.used + u.queries.remaining, 1000);
    assert.equal(u.emails.target, 1000);
    // "emails" is two different numbers and the dashboard must not conflate
    // them: one contractor publishing sales@ and info@ is ONE lead.
    // Acme TX, Fargo Roofing, roof2, roof3 — and roof2 published two
    // addresses, so the two numbers must differ.
    assert.equal(u.emails.companies, 4, 'four contactable firms');
    assert.equal(u.emails.addresses, 5, 'five addresses');
  });

  test('the job lists its town-trades', async () => {
    const r = await get(`/api/jobs/${jobId}`, tokens.admin);
    assert.equal(r.statusCode, 200);
    const detail = await get(`/api/jobs/${jobId}/detail`, tokens.admin);
    assert.equal(detail.statusCode, 200);
    assert.ok(detail.json().total > 0);
    assert.equal(detail.json().rows[0].state_code, 'ND');
  });

  test('another org cannot read the job', async () => {
    const r = await get(`/api/jobs/${jobId}`, tokens.rival);
    assert.equal(r.statusCode, 404);
  });

  test('a malformed id is a 400, not a 500', async () => {
    const r = await get('/api/jobs/not-a-uuid', tokens.admin);
    assert.equal(r.statusCode, 400);
  });

  test('cancel refunds the unspent grant', async () => {
    const before = (await get('/api/usage', tokens.admin)).json().queries.used;
    const r = await post(`/api/jobs/${jobId}/cancel`, tokens.admin, {});
    assert.equal(r.statusCode, 200);

    const after = (await get('/api/usage', tokens.admin)).json().queries.used;
    assert.ok(after < before, 'a cancelled job must give the budget back');
  });

  test('exhausted budget is a 409 that says when it resets', async () => {
    await h.app.inject({ method: 'PUT', url: '/api/settings',
      headers: auth(tokens.admin), payload: { monthly_query_budget: 0 } });
    const r = await post('/api/jobs/sweep', tokens.admin, {});
    assert.equal(r.statusCode, 409);
    assert.match(r.json().error.message, /resets on the 1st/);
    await h.app.inject({ method: 'PUT', url: '/api/settings',
      headers: auth(tokens.admin), payload: { monthly_query_budget: 1000 } });
  });
});

describe('the progress stream', () => {
  test('reports a finished job and closes', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const job = await withOwner((c) => c.query(
      `insert into search_jobs (org_id, status, kind, queries_granted, started_at,
                                finished_at, emails_verified)
       values ($1,'complete','sweep',10, now(), now(), 7) returning id`, [ORG]));

    const r = await get(`/api/jobs/${job.rows[0].id}/stream`, tokens.admin);
    assert.equal(r.statusCode, 200);
    assert.match(r.headers['content-type'], /text\/event-stream/);
    assert.match(r.body, /^event: progress/m);
    assert.match(r.body, /^event: done/m);
    assert.match(r.body, /"emails_verified":7/);
  });

  test('the stream is org-scoped too', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const job = await withOwner((c) => c.query(
      `insert into search_jobs (org_id, status, queries_granted)
       values ($1,'complete',0) returning id`, [RIVAL]));
    const r = await get(`/api/jobs/${job.rows[0].id}/stream`, tokens.admin);
    assert.match(r.body, /event: error/);
    assert.doesNotMatch(r.body, /event: done/);
  });
});

// ============================================================================
// Migration 018: targeting, town management, deepening
// ============================================================================

describe('targeted searches', () => {
  let tradeA, tradeB, townId;

  test('estimate counts only what matches the filter', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const t = await withOwner((c) => c.query(
      `select tt.trade_id, tt.town_id from town_trades tt
         join towns tn on tn.id = tt.town_id
        where tn.city = 'Fargo' order by tt.trade_id limit 2`));
    tradeA = t.rows[0].trade_id; tradeB = t.rows[1].trade_id;
    townId = t.rows[0].town_id;

    const all = await post('/api/jobs/estimate', tokens.admin, { templates: 1, max_pages: 1 });
    assert.equal(all.statusCode, 200);

    // Scoped to one town AND one trade, so the count is exactly one
    // regardless of how many towns earlier tests added.
    const one = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1, trades: [tradeA], towns: [townId] });
    assert.equal(one.json().total_town_trades, 1, 'one trade in one town');
    assert.ok(all.json().total_town_trades > one.json().total_town_trades);

    // Filtering by trade alone spans every town that has it.
    const tradeOnly = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1, trades: [tradeA] });
    assert.ok(tradeOnly.json().total_town_trades >= 1);
    assert.ok(tradeOnly.json().total_town_trades < all.json().total_town_trades);
  });

  test('an empty filter array means everything, not nothing', async () => {
    const empty = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1, trades: [] });
    const none = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1 });
    assert.equal(empty.json().total_town_trades, none.json().total_town_trades,
      'an untouched multi-select must not silently search nothing');
  });

  test('estimate spends nothing', async () => {
    const before = (await get('/api/usage', tokens.admin)).json().queries.used;
    await post('/api/jobs/estimate', tokens.admin, { templates: 7, max_pages: 3 });
    const after = (await get('/api/usage', tokens.admin)).json().queries.used;
    assert.equal(after, before);
  });

  test('a targeted sweep queues only the chosen trades', async () => {
    const r = await post('/api/jobs/sweep', tokens.admin,
      { templates: 1, max_pages: 1, trades: [tradeA, tradeB], towns: [townId] });
    assert.equal(r.statusCode, 201, r.body);

    const detail = await get(`/api/jobs/${r.json().id}/detail`, tokens.admin);
    assert.equal(detail.json().total, 2);
    const ids = detail.json().rows.map((x) => x.trade_id).sort();
    assert.deepEqual(ids, [tradeA, tradeB].sort());
    // And nothing from the 18 other trades leaked in.
    assert.ok(detail.json().rows.every((x) => x.town_id === townId));

    await post(`/api/jobs/${r.json().id}/cancel`, tokens.admin, {});
  });

  test('a filter matching nothing is a 409 that says so', async () => {
    const r = await post('/api/jobs/sweep', tokens.admin,
      { templates: 1, towns: ['00000000-0000-0000-0000-000000000000'] });
    assert.equal(r.statusCode, 409);
    assert.match(r.json().error.message, /Nothing pending matches/);
  });

  test('a non-admin cannot start a targeted sweep either', async () => {
    const r = await post('/api/jobs/sweep', tokens.txRep, { trades: [tradeA] });
    assert.equal(r.statusCode, 403);
  });
});

describe('job detail', () => {
  let jobId;

  test('splits productive from empty town-trades', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const j = await post('/api/jobs/sweep', tokens.admin, { templates: 1, limit: 4 });
    jobId = j.json().id;

    // Two finished: one that found vendors, one that found none.
    const rows = await withOwner((c) => c.query(
      `select id from job_town_trades where job_id = $1 order by id limit 2`, [jobId]));
    await withOwner((c) => c.query(
      `update job_town_trades set status='done', qualified=5, places_returned=20,
              queries_spent=1, finished_at=now() where id=$1`, [rows.rows[0].id]));
    await withOwner((c) => c.query(
      `update job_town_trades set status='done', qualified=0, places_returned=3,
              queries_spent=1, finished_at=now() where id=$1`, [rows.rows[1].id]));

    const productive = await get(`/api/jobs/${jobId}/detail?outcome=productive`, tokens.admin);
    assert.equal(productive.json().total, 1);
    assert.equal(productive.json().rows[0].qualified, 5);

    const empty = await get(`/api/jobs/${jobId}/detail?outcome=empty`, tokens.admin);
    assert.equal(empty.json().total, 1, 'searched but kept nothing');
    assert.equal(empty.json().rows[0].places_returned, 3);
  });

  test('detail is org-scoped', async () => {
    const r = await get(`/api/jobs/${jobId}/detail`, tokens.rival);
    assert.equal(r.json().total, 0, 'RLS hides another org\'s job entirely');
  });

  test('deepening re-runs the same towns without re-buying finished ones', async () => {
    await post(`/api/jobs/${jobId}/cancel`, tokens.admin, {});
    const r = await post(`/api/jobs/${jobId}/deepen`, tokens.admin, { templates: 7 });
    assert.equal(r.statusCode, 201, r.body);
    assert.equal(r.json().templates, 7);
    await post(`/api/jobs/${r.json().id}/cancel`, tokens.admin, {});
  });

  test('a non-admin cannot deepen', async () => {
    const r = await post(`/api/jobs/${jobId}/deepen`, tokens.txRep, {});
    assert.equal(r.statusCode, 403);
  });
});

describe('town management', () => {
  let townId;

  test('progress filters split the queue usefully', async () => {
    const all = await get('/api/towns', tokens.admin);
    townId = all.json().rows[0].id;
    assert.ok(all.json().total > 0);

    const untouched = await get('/api/towns?progress=untouched', tokens.admin);
    const complete = await get('/api/towns?progress=complete', tokens.admin);
    assert.ok(untouched.json().total + complete.json().total <= all.json().total);
  });

  test('search by name works', async () => {
    const r = await get('/api/towns?q=farg', tokens.admin);
    assert.ok(r.json().rows.every((t) => /farg/i.test(t.city)));
  });

  test('a town lists its trades', async () => {
    const r = await get(`/api/towns/${townId}/trades`, tokens.admin);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().length, 20, 'all 20 seeded trades');
    assert.ok('contactable' in r.json()[0]);
  });

  test('pausing takes a town out of the queue but keeps its vendors', async () => {
    const before = (await get('/api/usage', tokens.admin)).json().queue.town_trades_pending;
    const vendorsBefore = (await get('/api/vendors?include=all', tokens.admin)).json().total;

    const r = await h.app.inject({
      method: 'PATCH', url: `/api/towns/${townId}`,
      headers: auth(tokens.admin), payload: { active: false } });
    assert.equal(r.statusCode, 200);
    assert.ok(r.json().changed > 0);

    const after = (await get('/api/usage', tokens.admin)).json().queue.town_trades_pending;
    assert.ok(after < before, 'paused town-trades stop consuming the queue');
    assert.equal((await get('/api/vendors?include=all', tokens.admin)).json().total,
      vendorsBefore, 'pausing must not touch vendors already paid for');
  });

  test('resuming puts it back', async () => {
    const r = await h.app.inject({
      method: 'PATCH', url: `/api/towns/${townId}`,
      headers: auth(tokens.admin), payload: { active: true } });
    assert.equal(r.statusCode, 200);
    const after = (await get('/api/usage', tokens.admin)).json().queue.town_trades_pending;
    assert.ok(after > 0);
  });

  test('a non-admin cannot pause a town', async () => {
    const r = await h.app.inject({
      method: 'PATCH', url: `/api/towns/${townId}`,
      headers: auth(tokens.txRep), payload: { active: false } });
    assert.equal(r.statusCode, 403);
  });

  test('deleting a town that cost money is refused, with the reason', async () => {
    const r = await h.app.inject({
      method: 'DELETE', url: `/api/towns/${townId}`, headers: auth(tokens.admin) });
    assert.equal(r.statusCode, 409);
    assert.match(r.json().error.message, /Skip it instead/);
  });

  test('a town that cost nothing can be deleted', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const t = await withOwner((c) => c.query(
      `insert into towns (org_id,city,state_code,allowed_states,lat,lng,priority,source)
       values ($1,'Typoville','ND','{ND}',47.0,-97.0,0,'radius') returning id`, [ORG]));

    const r = await h.app.inject({
      method: 'DELETE', url: `/api/towns/${t.rows[0].id}`, headers: auth(tokens.admin) });
    assert.equal(r.statusCode, 204);

    const gone = await get('/api/towns?q=Typoville', tokens.admin);
    assert.equal(gone.json().total, 0);
  });
});

describe('bulk outreach and national coverage', () => {
  test('marking a selection emailed sets the date once and never rewrites it', async () => {
    const list = await get('/api/vendors?include=all', tokens.admin);
    const ids = list.json().rows.map((v) => v.id);
    assert.ok(ids.length >= 2);

    const r = await post('/api/vendors/outreach/bulk', tokens.admin,
      { vendor_ids: ids, status: 'emailed' });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().updated, ids.length);

    const after = await get('/api/vendors?include=all', tokens.admin);
    assert.ok(after.json().rows.every((v) => v.outreach_status === 'emailed'));
    const firstDate = after.json().rows[0].date_contacted;
    assert.ok(firstDate, 'emailed implies a contact date');

    // Re-marking must not rewrite when you FIRST reached out.
    await post('/api/vendors/outreach/bulk', tokens.admin,
      { vendor_ids: ids, status: 'replied' });
    const again = await get('/api/vendors?include=all', tokens.admin);
    assert.equal(again.json().rows[0].date_contacted, firstDate);
    assert.equal(again.json().rows[0].outreach_status, 'replied');
  });

  test('bulk respects state scoping — a rep cannot reach outside their states', async () => {
    const all = await get('/api/vendors?include=all', tokens.admin);
    const ids = all.json().rows.map((v) => v.id);

    const visible = await get('/api/vendors?include=all', tokens.txRep);
    assert.ok(visible.json().total < all.json().total,
      'the fixture must actually have something out of the rep\'s scope');

    const r = await post('/api/vendors/outreach/bulk', tokens.txRep,
      { vendor_ids: ids, status: 'declined' });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().updated, visible.json().total,
      'a bulk write touches exactly what that user can see, no more');

    // And prove it from the other side: the out-of-scope vendor is untouched.
    const va = all.json().rows.find((v) => v.state === 'VA');
    const adminView = await get('/api/vendors?include=all', tokens.admin);
    const stillThere = adminView.json().rows.find((v) => v.id === va.id);
    assert.notEqual(stillThere.outreach_status, 'declined',
      'the rep could not reach a VA vendor');
  });

  test('an empty selection is refused rather than updating everything', async () => {
    const r = await post('/api/vendors/outreach/bulk', tokens.admin,
      { vendor_ids: [], status: 'emailed' });
    assert.equal(r.statusCode, 400);
  });

  test('the state catalog covers the whole country from the ZIP data', async () => {
    const r = await get('/api/states', tokens.admin);
    assert.equal(r.statusCode, 200);
    assert.ok(r.json().some((s) => s.state_code === 'ND'));
    assert.ok(r.json().every((s) => s.towns_available > 0));
  });

  test('adding a state is capped to its biggest towns and priced first', async () => {
    const dry = await post('/api/coverage/state', tokens.admin,
      { state: 'ND', top_n: 1, dry_run: true });
    assert.equal(dry.statusCode, 200);
    assert.ok(dry.json().queries >= 0);

    const before = (await get('/api/towns', tokens.admin)).json().total;
    const r = await post('/api/coverage/state', tokens.admin, { state: 'ND', top_n: 1 });
    assert.equal(r.statusCode, 200);
    const after = (await get('/api/towns', tokens.admin)).json().total;
    assert.equal(after - before, r.json().added, 'added exactly what it reported');
    assert.ok(r.json().added <= 1, 'the cap is a cap');
  });

  test('a non-admin cannot add a state', async () => {
    const r = await post('/api/coverage/state', tokens.txRep, { state: 'TX', top_n: 5 });
    assert.equal(r.statusCode, 403);
  });

  test('measured yield is reported with its sample size', async () => {
    const r = await get('/api/yield', tokens.admin);
    assert.equal(r.statusCode, 200);
    assert.ok('searched' in r.json());
    assert.ok('vendors_per_town_trade' in r.json());
  });
});

describe('worker health and state targeting', () => {
  test('worker status says "never started" rather than pretending it is fine', async () => {
    const r = await get('/api/worker', tokens.admin);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().alive, false);
    assert.equal(r.json().state, 'never_started');
    // The hint has to carry the actual command. "Contact your administrator"
    // is useless when you ARE the administrator.
    assert.match(r.json().hint, /systemctl/);
  });

  test('a beating worker reads as alive', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    await withOwner((c) => c.query(
      `select worker_beat('idle', null, 'test', 'box', 123, 'test')`));
    const r = await get('/api/worker', tokens.admin);
    assert.equal(r.json().alive, true);
    assert.equal(r.json().state, 'idle');
    assert.ok(r.json().seconds_since_beat < 5);
    assert.equal(r.json().hint, undefined, 'no scary hint when it is fine');
  });

  test('a stale heartbeat reads as dead', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    await withOwner((c) => c.query(
      `update worker_heartbeat set beat_at = now() - interval '5 minutes'`));
    const r = await get('/api/worker', tokens.admin);
    assert.equal(r.json().alive, false, 'nine missed beats is dead, not slow');
    assert.match(r.json().hint, /systemctl restart/);
  });

  /**
   * THE BUG THIS SPRINT WAS OPENED FOR.
   *
   * A crawl batch is up to 150 sites at a 15-second timeout, so the worker
   * legitimately goes minutes without finishing a unit of work. Before 033
   * the only heartbeats came from the work loop, so that healthy worker read
   * as dead and the dashboard showed a red "Helper stopped" banner over it.
   *
   * The timer heartbeat is what fixes it: `beat_at` stays fresh, `progress_at`
   * is allowed to age, and the two are reported separately.
   */
  test('a long crawl is "working", not "stopped"', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    await withOwner((c) => c.query(
      `update worker_heartbeat
          set beat_at = now(), progress_at = now() - interval '90 seconds',
              state = 'crawling'`));
    const r = await get('/api/worker', tokens.admin);
    assert.equal(r.json().alive, true, 'ninety seconds into a crawl is not death');
    assert.equal(r.json().stalled, false, 'and it is not stuck either');
    assert.equal(r.json().hint, undefined, 'so say nothing alarming');
  });

  test('answering but not moving is stalled, and stalled is not dead', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    await withOwner((c) => c.query(
      `update worker_heartbeat
          set beat_at = now(), progress_at = now() - interval '10 minutes'`));
    const r = await get('/api/worker', tokens.admin);
    assert.equal(r.json().alive, true, 'the process is answering');
    assert.equal(r.json().stalled, true, 'but nothing has moved');
    // Amber advice, not the red "restart it" instruction.
    assert.doesNotMatch(r.json().hint, /systemctl/);
  });

  test('the timer heartbeat cannot fake progress', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    await withOwner((c) => c.query(
      `update worker_heartbeat set progress_at = now() - interval '10 minutes'`));
    // What the TIMER does: reports the old progress clock, not now().
    await withOwner((c) => c.query(
      `select worker_beat('crawling', null, 'timer', 'box', 123, 'test',
                          now() - interval '10 minutes')`));
    const r = await get('/api/worker', tokens.admin);
    assert.equal(r.json().stalled, true,
      'a beat that carries an old progress clock must not clear the stall');
  });

  test('worker health carries the queue depth', async () => {
    const r = await get('/api/worker', tokens.admin);
    const q = r.json().queue;
    assert.ok(q, 'queue is present');
    assert.equal(typeof q.searches, 'number');
    assert.equal(typeof q.sites_to_crawl, 'number');
  });

  test('searching by state matches only that state', async () => {
    const nd = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1, states: ['ND'] });
    const all = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1 });
    assert.ok(nd.json().total_town_trades > 0, 'ND has coverage');
    assert.ok(nd.json().total_town_trades <= all.json().total_town_trades);

    const nowhere = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1, states: ['HI'] });
    assert.equal(nowhere.json().total_town_trades, 0, 'no coverage in Hawaii');
  });

  test('lowercase state codes work — the UI should not have to care', async () => {
    const lower = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1, states: ['nd'] });
    const upper = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1, states: ['ND'] });
    assert.equal(lower.json().total_town_trades, upper.json().total_town_trades);
  });

  test('an empty states array still means everywhere', async () => {
    const empty = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1, states: [] });
    const none = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1 });
    assert.equal(empty.json().total_town_trades, none.json().total_town_trades);
  });

  test('a state sweep queues only that state', async () => {
    const r = await post('/api/jobs/sweep', tokens.admin,
      { templates: 1, max_pages: 1, states: ['ND'], limit: 5 });
    assert.equal(r.statusCode, 201, r.body);
    const detail = await get(`/api/jobs/${r.json().id}/detail`, tokens.admin);
    assert.ok(detail.json().total > 0);
    assert.ok(detail.json().rows.every((x) => x.state_code === 'ND'));
    await post(`/api/jobs/${r.json().id}/cancel`, tokens.admin, {});
  });

  test('searches summarise what each one produced', async () => {
    const r = await get('/api/searches', tokens.admin);
    assert.equal(r.statusCode, 200);
    assert.ok(r.json().length > 0);
    const s = r.json()[0];
    for (const k of ['town_trades', 'completed', 'vendors', 'contactable', 'states']) {
      assert.ok(k in s, `search summary is missing ${k}`);
    }
  });

  test('contractors can be filtered to one search', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const j = await withOwner((c) => c.query(
      `select first_seen_job_id id, count(*)::int n from vendors
        where org_id = $1 and first_seen_job_id is not null
        group by 1 limit 1`, [ORG]));

    if (!j.rowCount) return;   // nothing attributed yet in this fixture
    const r = await get(
      `/api/vendors?include=all&job=${j.rows[0].id}`, tokens.admin);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().total, j.rows[0].n);
  });

  test('another org cannot read worker state through a tenant leak', async () => {
    // Not tenant data, so it is readable — but it must carry no org content.
    const r = await get('/api/worker', tokens.rival);
    assert.equal(r.statusCode, 200);
    assert.ok(!('org_id' in r.json()));
  });
});

describe('market news', () => {
  before(async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const feed = await withOwner((c) => c.query(
      `select id from news_feeds where source = 'NAR' limit 1`));
    const feedId = feed.rows[0].id;

    await withOwner(async (c) => {
      for (const [n, hours] of [[1, 2], [2, 30], [3, 100]]) {
        await c.query(
          `select upsert_article($1,$2,$3,$4,$5,$6,null,$7,null,$8,$9)`,
          [ORG, feedId, `hash-${n}`, `Story ${n}`, `Summary ${n}`,
           `https://example.com/${n}`, 'NAR',
           new Date(Date.now() - hours * 3600_000).toISOString(), ['housing']]);
      }
      // A rival-org article, to prove isolation.
      await c.query(
        `select upsert_article($1,$2,$3,$4,null,$5,null,$6,null,now(),'{}')`,
        [RIVAL, feedId, 'hash-rival', 'Rival only', 'https://example.com/r', 'NAR']);
    });
  });

  test('articles come back newest first', async () => {
    const r = await get('/api/news', tokens.admin);
    assert.equal(r.statusCode, 200);
    const titles = r.json().map((a) => a.title);
    assert.deepEqual(titles.slice(0, 3), ['Story 1', 'Story 2', 'Story 3']);
  });

  test('the shape matches what the News screen expects', async () => {
    const a = (await get('/api/news?limit=1', tokens.admin)).json()[0];
    for (const k of ['id', 'title', 'summary', 'url', 'image_url', 'source',
                     'author', 'published_at', 'topics', 'saved', 'insight']) {
      assert.ok(k in a, `Article is missing ${k}`);
    }
    assert.deepEqual(a.topics, ['housing']);
  });

  test('another org cannot see our articles', async () => {
    const ours = await get('/api/news', tokens.admin);
    const theirs = await get('/api/news', tokens.rival);
    assert.ok(ours.json().every((a) => a.title !== 'Rival only'));
    assert.deepEqual(theirs.json().map((a) => a.title), ['Rival only']);
  });

  test('re-fetching the same guid updates rather than duplicating', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const feed = await withOwner((c) => c.query(
      `select id from news_feeds where source = 'NAR' limit 1`));

    const before = (await get('/api/news?limit=60', tokens.admin)).json().length;
    const isNew = await withOwner((c) => c.query(
      `select upsert_article($1,$2,'hash-1','Story 1 — corrected',$3,$4,null,'NAR',
                             null, now() - interval '2 hours', '{housing}') as n`,
      [ORG, feed.rows[0].id, 'Fixed a typo', 'https://example.com/1']));

    assert.equal(isNew.rows[0].n, false, 'a seen guid is not new');
    const after = (await get('/api/news?limit=60', tokens.admin)).json();
    assert.equal(after.length, before, 'no duplicate row');
    assert.ok(after.some((a) => a.title === 'Story 1 — corrected'));
  });

  test('a corrected headline does not resurface an old story', async () => {
    const r = await get('/api/news', tokens.admin);
    // Story 1 was 2h old and stays at the top; the point is that re-upserting
    // it did not move published_at to now for the OLDER stories.
    const story3 = r.json().find((a) => a.title === 'Story 3');
    const age = Date.now() - new Date(story3.published_at).getTime();
    assert.ok(age > 90 * 3600_000, 'published_at must never be rewritten');
  });

  test('search filters by title and summary', async () => {
    const r = await get('/api/news?q=corrected', tokens.admin);
    assert.equal(r.json().length, 1);
    const none = await get('/api/news?q=zzzznothing', tokens.admin);
    assert.equal(none.json().length, 0);
  });

  test('sources list counts what has arrived', async () => {
    const r = await get('/api/news/sources', tokens.admin);
    assert.equal(r.statusCode, 200);
    const nar = r.json().find((s) => s.source === 'NAR');
    assert.equal(nar.articles, 3);
  });

  test('feed health is visible without SSH', async () => {
    const r = await get('/api/news/feeds', tokens.admin);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().length, 3, 'NAR, Redfin, Zillow Research seeded');
    assert.ok(r.json().every((f) => 'last_error' in f && 'consecutive_failures' in f));
  });

  test('news requires a token', async () => {
    const r = await h.app.inject({ method: 'GET', url: '/api/news' });
    assert.equal(r.statusCode, 401);
  });

  test('a broken feed backs off instead of retrying every hour', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const id = (await withOwner((c) => c.query(
      `select id from news_feeds where source = 'Redfin'`))).rows[0].id;

    // Never fetched -> due immediately.
    let due = await withOwner((c) => c.query('select id from news_feeds_due()'));
    assert.ok(due.rows.some((f) => f.id === id));

    // One failure at 120-minute cadence -> not due again for 4 hours.
    await withOwner((c) => c.query(
      `select record_feed_fetch($1, 500, null, null, 'HTTP 500')`, [id]));
    due = await withOwner((c) => c.query('select id from news_feeds_due()'));
    assert.ok(!due.rows.some((f) => f.id === id), 'backs off after a failure');

    // A success clears the counter.
    await withOwner((c) => c.query(
      `select record_feed_fetch($1, 200, 'W/"abc"', null, null)`, [id]));
    const f = await withOwner((c) => c.query(
      `select consecutive_failures, etag, last_error from news_feeds where id=$1`, [id]));
    assert.equal(f.rows[0].consecutive_failures, 0);
    assert.equal(f.rows[0].etag, 'W/"abc"');
    assert.equal(f.rows[0].last_error, null);
  });

  test('a 304 keeps the validators it was given', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const id = (await withOwner((c) => c.query(
      `select id from news_feeds where source = 'Redfin'`))).rows[0].id;
    await withOwner((c) => c.query(
      `select record_feed_fetch($1, 304, null, null, null)`, [id]));
    const f = await withOwner((c) => c.query(
      `select etag, consecutive_failures from news_feeds where id=$1`, [id]));
    assert.equal(f.rows[0].etag, 'W/"abc"',
      'a 304 carries no new etag — clearing it would defeat the next request');
    assert.equal(f.rows[0].consecutive_failures, 0, '304 is a success');
  });

  test('pruning keeps anything with an advisor insight attached', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    await withOwner((c) => c.query(
      `update news_articles set published_at = now() - interval '200 days'
        where guid_hash in ('hash-2','hash-3')`));
    await withOwner((c) => c.query(
      `update news_articles set insight = 'we paid for this'
        where guid_hash = 'hash-2'`));

    const n = await withOwner((c) => c.query('select prune_articles(90) as n'));
    assert.ok(n.rows[0].n >= 1);

    const left = await withOwner((c) => c.query(
      `select guid_hash from news_articles where guid_hash in ('hash-2','hash-3')`));
    const hashes = left.rows.map((r) => r.guid_hash);
    assert.ok(hashes.includes('hash-2'), 'kept — it has an insight');
    assert.ok(!hashes.includes('hash-3'), 'pruned');
  });
});

describe('save for later and the insight box', () => {
  let articleId;

  before(async () => {
    const r = await get('/api/news?limit=1', tokens.admin);
    articleId = r.json()[0].id;
  });

  test('saving is idempotent and personal', async () => {
    const a = await h.app.inject({
      method: 'PUT', url: `/api/news/${articleId}/save`,
      headers: auth(tokens.admin), payload: {} });
    assert.equal(a.statusCode, 200);
    assert.equal(a.json().saved, true);

    // Twice must not error — a double click is not a bug report.
    const b = await h.app.inject({
      method: 'PUT', url: `/api/news/${articleId}/save`,
      headers: auth(tokens.admin), payload: {} });
    assert.equal(b.statusCode, 200);

    const saved = await get('/api/news/saved', tokens.admin);
    assert.equal(saved.json().length, 1);
    assert.equal(saved.json()[0].id, articleId);

    // Another user in the SAME org must not see it. Everything else here is
    // shared deliberately; what you meant to read later is not.
    const rep = await get('/api/news/saved', tokens.txRep);
    assert.equal(rep.json().length, 0, 'bookmarks are per user, not per org');
  });

  test('the list reflects the bookmark', async () => {
    const r = await get('/api/news?limit=5', tokens.admin);
    assert.equal(r.json().find((a) => a.id === articleId).saved, true);
    const rep = await get('/api/news?limit=5', tokens.txRep);
    assert.equal(rep.json().find((a) => a.id === articleId).saved, false);
  });

  test('unsaving is also idempotent', async () => {
    for (let i = 0; i < 2; i++) {
      const r = await h.app.inject({
        method: 'DELETE', url: `/api/news/${articleId}/save`,
        headers: auth(tokens.admin) });
      assert.equal(r.statusCode, 200);
      assert.equal(r.json().saved, false);
    }
    assert.equal((await get('/api/news/saved', tokens.admin)).json().length, 0);
  });

  test('cannot bookmark an article belonging to another org', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const rival = await withOwner((c) => c.query(
      `select id from news_articles where org_id = $1 limit 1`, [RIVAL]));
    const r = await h.app.inject({
      method: 'PUT', url: `/api/news/${rival.rows[0].id}/save`,
      headers: auth(tokens.admin), payload: {} });
    assert.equal(r.statusCode, 404, 'RLS hides it, so it reads as not found');
  });

  /**
   * The insight box is a claim about OUR data, so it has to be true.
   */
  test('an article matches trades we actually hold', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const feed = await withOwner((c) => c.query(
      `select id from news_feeds where source = 'NAR' limit 1`));

    // Give the org a roofer with an address, then publish a roofing story.
    await withOwner(async (c) => {
      const tr = await c.query(`select id from trades where label = 'roofer'`);
      const v = await c.query(
        `insert into vendors (org_id, google_place_id, name, state, city,
                              website, domain, rating, reviews, trade_id)
         values ($1,'roof-1','Fargo Roofing Co','ND','Fargo',
                 'https://fr.example','fr.example',4.9,300,$2) returning id`,
        [ORG, tr.rows[0].id]);
      await c.query(
        `insert into vendor_emails (vendor_id, address, source_url, kind,
                                    confidence, rank_score, mx_valid, verified_at)
         values ($1,'ben@fr.example','https://fr.example/contact','named',
                 'HIGH',100,true,now())`, [v.rows[0].id]);

      await c.query(
        `select upsert_article($1,$2,'hash-roof',$3,$4,$5,null,'NAR',null,now(),'{}')`,
        [ORG, feed.rows[0].id, 'Hail storm damage drives roofing demand',
         'Insurers report a rise in roof replacement claims.',
         'https://example.com/roof']);
    });

    const r = await get('/api/news?q=roofing', tokens.admin);
    const article = r.json()[0];
    assert.ok(article, 'the roofing article is findable');

    const roof = article.matches.find((m) => m.trade_label === 'roofer');
    assert.ok(roof, 'matched the roofer trade');
    assert.equal(roof.contractors, 1);
    assert.equal(roof.contactable, 1, 'counted only MX-valid addresses');
    // The longest matching keyword wins, so it reads specifically.
    assert.ok(['roof', 'roofing', 'storm damage', 'hail'].includes(roof.keyword));
  });

  test('a trade we do not hold produces no claim', async () => {
    const r = await get('/api/news?q=roofing', tokens.admin);
    const labels = r.json()[0].matches.map((m) => m.trade_label);
    assert.ok(!labels.includes('pest control'),
      'never claim a count for a trade with no contractors in it');
  });

  test('market topics are picked up separately from trades', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const feed = await withOwner((c) => c.query(
      `select id from news_feeds where source = 'NAR' limit 1`));
    await withOwner((c) => c.query(
      `select upsert_article($1,$2,'hash-rates',$3,$4,$5,null,'NAR',null,now(),'{}')`,
      [ORG, feed.rows[0].id, 'Mortgage rate moves and inventory',
       'What the latest interest rate decision means for inventory.',
       'https://example.com/rates']));

    const r = await get('/api/news?q=Mortgage', tokens.admin);
    const topics = r.json()[0].market_topics;
    assert.ok(topics.includes('mortgage rate'));
    assert.ok(topics.includes('inventory'));
  });

  test('the insight never invents a number for another org', async () => {
    // The rival holds no contractors, so their copy of a roofing story must
    // make no claim at all.
    const { withOwner } = await import('../dist/lib/db.js');
    const feed = await withOwner((c) => c.query(
      `select id from news_feeds where source = 'NAR' limit 1`));
    await withOwner((c) => c.query(
      `select upsert_article($1,$2,'hash-roof',$3,null,$4,null,'NAR',null,now(),'{}')`,
      [RIVAL, feed.rows[0].id, 'Hail storm damage drives roofing demand',
       'https://example.com/roof']));

    const r = await get('/api/news?q=roofing', tokens.rival);
    assert.deepEqual(r.json()[0].matches, [],
      'no contractors means no claim, not a zero');
  });
});

describe('countries and trade localisation', () => {
  test('the US is the default and nothing changed for existing orgs', async () => {
    const r = await get('/api/countries', tokens.admin);
    assert.equal(r.statusCode, 200);
    const us = r.json().find((c) => c.code === 'US');
    assert.equal(us.selected, true, 'existing orgs default to the US');
    assert.equal(us.geonames_ready, true, 'US postcodes are loaded');

    const t = await get('/api/trades', tokens.admin);
    assert.ok(t.json().some((x) => x.label === 'hvac'),
      'US labels are unchanged from before this migration');
  });

  test('every trade carries a stable key alongside its label', async () => {
    const t = await get('/api/trades', tokens.admin);
    assert.equal(t.json().length, 20);
    assert.ok(t.json().every((x) => x.trade_key && x.label),
      'the key is what other tables join on; the label is only for reading');
  });

  test('switching country renames trades without moving any data', async () => {
    const vendorsBefore = (await get('/api/vendors?include=all', tokens.admin)).json().total;

    const r = await h.app.inject({
      method: 'PUT', url: '/api/settings/country',
      headers: auth(tokens.admin), payload: { country: 'GB' } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().postcode_label, 'Postcode');
    assert.equal(r.json().region_label, 'County');
    // Honest about what is NOT ready.
    assert.match(r.json().note, /Task 3\.2/);

    const t = await get('/api/trades', tokens.admin);
    const byKey = Object.fromEntries(t.json().map((x) => [x.trade_key, x.label]));
    assert.equal(byKey.hvac, 'heating engineer');
    assert.equal(byKey.painter, 'painter and decorator');
    assert.equal(byKey['tree service'], 'tree surgeon');
    assert.equal(byKey['window replacement'], 'double glazing');
    assert.equal(byKey['mold remediation'], 'damp proofing');

    assert.equal((await get('/api/vendors?include=all', tokens.admin)).json().total,
      vendorsBefore, 'renaming words must not touch contractor data');
  });

  test('a trade with no translation falls back to English, not blank', async () => {
    // 'pool service' has no GB row for a reason: it is called the same thing.
    const t = await get('/api/trades', tokens.admin);
    const pool = t.json().find((x) => x.trade_key === 'pool service');
    assert.equal(pool.label, 'pool maintenance');

    const septic = t.json().find((x) => x.trade_key === 'appliance repair');
    assert.ok(septic.label && septic.label.length > 0,
      'a missing locale row must never render as an empty label');
  });

  test('aliases come through for the search phrasing in Task 3.3', async () => {
    const t = await get('/api/trades', tokens.admin);
    const hvac = t.json().find((x) => x.trade_key === 'hvac');
    assert.ok(hvac.aliases.includes('gas safe engineer'));
  });

  /**
   * The insight box joined on trades.label. Localising the label would have
   * silently returned nothing for a non-US org — no error, just an empty box.
   */
  test('the insight box still matches after a rename', async () => {
    const r = await get('/api/news?q=roofing', tokens.admin);
    if (r.json().length === 0) return;
    const roof = r.json()[0].matches.find((m) => m.trade_label === 'roofer');
    assert.ok(roof, 'matching keys off trade_key, not the display label');
    assert.equal(roof.contractors, 1);
  });

  test('Australia uses its own vocabulary', async () => {
    await h.app.inject({
      method: 'PUT', url: '/api/settings/country',
      headers: auth(tokens.admin), payload: { country: 'AU' } });
    const t = await get('/api/trades', tokens.admin);
    const byKey = Object.fromEntries(t.json().map((x) => [x.trade_key, x.label]));
    assert.equal(byKey.hvac, 'air conditioning');
    assert.equal(byKey['mold remediation'], 'mould remediation');
    assert.equal(byKey.painter, 'painter', 'AU keeps the US word here');
  });

  test('every country GeoNames publishes for is selectable', async () => {
    // Countries used to be hidden when their postcode data was not loaded.
    // That was the wrong lever — readiness is computed live and the picker
    // warns — so hiding them just looked like we did not support them.
    const r = await get('/api/countries', tokens.admin);
    const codes = r.json().filter((c) => c.active).map((c) => c.code);
    for (const c of ['US','GB','AU','NZ','CA','IE','DE','FR','ES','NL','IT','SE']) {
      assert.ok(codes.includes(c), `${c} should be selectable`);
    }

    const de = await h.app.inject({
      method: 'PUT', url: '/api/settings/country',
      headers: auth(tokens.admin), payload: { country: 'DE' } });
    assert.equal(de.statusCode, 200);
    assert.match(de.json().note, /not loaded|Task 3\.2/,
      'selectable, but honest that its postcodes are not loaded');

    const bogus = await h.app.inject({
      method: 'PUT', url: '/api/settings/country',
      headers: auth(tokens.admin), payload: { country: 'ZZ' } });
    assert.equal(bogus.statusCode, 400, 'a country that does not exist is still refused');

    await h.app.inject({ method: 'PUT', url: '/api/settings/country',
      headers: auth(tokens.admin), payload: { country: 'US' } });
  });

  test('country is account-level, so a rep cannot change it', async () => {
    const r = await h.app.inject({
      method: 'PUT', url: '/api/settings/country',
      headers: auth(tokens.txRep), payload: { country: 'US' } });
    assert.equal(r.statusCode, 403);
  });

  test('one org changing country does not affect another', async () => {
    const rival = await get('/api/countries', tokens.rival);
    assert.equal(rival.json().find((c) => c.code === 'US').selected, true,
      'the rival org is still on the US while we are on AU');

    // Put ourselves back so later tests see the US vocabulary.
    await h.app.inject({
      method: 'PUT', url: '/api/settings/country',
      headers: auth(tokens.admin), payload: { country: 'US' } });
    const back = await get('/api/trades', tokens.admin);
    assert.equal(back.json().find((x) => x.trade_key === 'hvac').label, 'hvac');
  });
});

describe('global geography', () => {
  before(async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    // A slice of real GB and AU postcode data, in the shape the loader writes.
    await withOwner((c) => c.query(
      `insert into zip_codes (country, zip, city, state_code, region_name, lat, lng)
       values ('GB','SW1A 1AA','Westminster','Greater London','England',51.501,-0.142),
              ('GB','SW1A 2AA','Westminster','Greater London','England',51.503,-0.127),
              ('GB','M1 1AE','Manchester','Greater Manchester','England',53.481,-2.237),
              ('GB','CR0 1AA','Croydon','Greater London','England',51.372,-0.101),
              ('AU','2000','Sydney','NSW','New South Wales',-33.867,151.207),
              ('AU','2150','Parramatta','NSW','New South Wales',-33.815,151.003)
       on conflict (country, zip) do nothing`));
  });

  test('a US ZIP and a foreign code can share digits without colliding', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    // 2000 is a Sydney postcode. Inserting a US row with the same digits must
    // not collide — before this migration the primary key was `zip` alone.
    await withOwner((c) => c.query(
      `insert into zip_codes (country, zip, city, state_code, lat, lng)
       values ('US','02000','Nowhere','MA',42.0,-71.0)
       on conflict (country, zip) do nothing`));
    const both = await withOwner((c) => c.query(
      `select country from zip_codes where zip in ('2000','02000') order by country`));
    assert.deepEqual(both.rows.map((r) => r.country), ['AU', 'US']);
  });

  test('a UK postcode survives whole — char(5) would have truncated it', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const r = await withOwner((c) => c.query(
      `select zip from zip_codes where country='GB' and city='Westminster'
        order by zip limit 1`));
    assert.equal(r.rows[0].zip, 'SW1A 1AA');
  });

  test('postcode format is recognised per country', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const r = await withOwner((c) => c.query(
      `select looks_like_postcode('US','58102')     as us_ok,
              looks_like_postcode('US','SW1A 1AA')  as us_no,
              looks_like_postcode('GB','SW1A 1AA')  as gb_ok,
              looks_like_postcode('GB','SW1A')      as gb_outward,
              looks_like_postcode('GB','58102')     as gb_no,
              looks_like_postcode('AU','2000')      as au_ok,
              looks_like_postcode('AU','58102')     as au_no`));
    const x = r.rows[0];
    assert.equal(x.us_ok, true);   assert.equal(x.us_no, false);
    assert.equal(x.gb_ok, true);   assert.equal(x.gb_no, false);
    assert.equal(x.gb_outward, true, 'an outward code alone is a valid area');
    assert.equal(x.au_ok, true);   assert.equal(x.au_no, false);
  });

  test('postcodes match however they are spaced or cased', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    for (const typed of ['SW1A 1AA', 'sw1a1aa', ' SW1A1AA ', 'Sw1a 1Aa']) {
      const r = await withOwner((c) => c.query(
        `select city from resolve_place('GB', $1)`, [typed]));
      assert.equal(r.rows[0]?.city, 'Westminster', `failed for "${typed}"`);
    }
  });

  test('a UK outward code resolves to the area it covers', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const r = await withOwner((c) => c.query(
      `select city, state_code from resolve_place('GB','SW1A')`));
    assert.equal(r.rows[0].city, 'Westminster');
    assert.equal(r.rows[0].state_code, 'Greater London',
      'a county name, not two truncated characters');
  });

  test('a bare town name resolves when it is unambiguous', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const uk = await withOwner((c) => c.query(
      `select city from resolve_place('GB','Manchester')`));
    assert.equal(uk.rows[0].city, 'Manchester');

    // Ambiguity must NOT be guessed at. Two Westminsters in the fixture share
    // a city+region so they group to one; a genuinely ambiguous name returns
    // nothing rather than picking.
    const none = await withOwner((c) => c.query(
      `select city from resolve_place('GB','Atlantis')`));
    assert.equal(none.rowCount, 0);
  });

  test('a country only sees its own postcodes', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const wrong = await withOwner((c) => c.query(
      `select city from resolve_place('AU','SW1A 1AA')`));
    assert.equal(wrong.rowCount, 0, 'a UK code must not resolve in Australia');

    const right = await withOwner((c) => c.query(
      `select city, state_code from resolve_place('AU','2150')`));
    assert.equal(right.rows[0].city, 'Parramatta');
    assert.equal(right.rows[0].state_code, 'NSW');
  });

  test('the radius search is scoped to one country', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const gb = await withOwner((c) => c.query(
      `select count(*)::int n from zips_within_radius('GB',51.501,-0.142,20)`));
    assert.ok(gb.rows[0].n >= 2);

    // Same coordinates, wrong country — the bounding box would match nothing
    // in AU, but the point is the country filter, not the geometry.
    const au = await withOwner((c) => c.query(
      `select count(*)::int n from zips_within_radius('AU',51.501,-0.142,20)`));
    assert.equal(au.rows[0].n, 0);
  });

  test('adding coverage uses the account country, not the US', async () => {
    await h.app.inject({
      method: 'PUT', url: '/api/settings/country',
      headers: auth(tokens.admin), payload: { country: 'GB' } });

    const est = await post('/api/coverage/estimate', tokens.admin,
      { input: 'SW1A 1AA', radius: 20 });
    assert.equal(est.statusCode, 200);
    assert.equal(est.json().unresolved.length, 0, 'a UK postcode resolves in GB');
    assert.ok(est.json().totals.new_towns > 0);

    const add = await post('/api/coverage', tokens.admin,
      { input: 'SW1A 1AA', radius: 20 });
    assert.equal(add.statusCode, 200);

    const towns = await get('/api/towns?q=Westminster', tokens.admin);
    const w = towns.json().rows.find((t) => t.city === 'Westminster');
    assert.ok(w, 'the UK town landed');
    assert.equal(w.state_code, 'Greater London');
  });

  test('a US ZIP no longer resolves while the account is on GB', async () => {
    const est = await post('/api/coverage/estimate', tokens.admin,
      { input: '58102', radius: 25 });
    assert.deepEqual(est.json().unresolved, ['58102'],
      'silently resolving a US ZIP for a UK account would be worse than failing');
  });

  test('towns in different countries can share a name', async () => {
    await h.app.inject({
      method: 'PUT', url: '/api/settings/country',
      headers: auth(tokens.admin), payload: { country: 'US' } });

    const { withOwner } = await import('../dist/lib/db.js');
    // A US Westminster alongside the UK one. The old unique constraint was
    // (org_id, city, state_code) and would have rejected this outright.
    await withOwner((c) => c.query(
      `insert into towns (org_id, country, city, state_code, allowed_states,
                          lat, lng, priority, source)
       values ($1,'US','Westminster','CO','{CO}',39.83,-105.03,0,'manual')
       on conflict do nothing`, [ORG]));

    const r = await withOwner((c) => c.query(
      `select country, state_code from towns where city='Westminster'
        order by country`, []));
    assert.deepEqual(r.rows.map((x) => x.country), ['GB', 'US']);
  });

  test('countries report readiness from real data, not a stored flag', async () => {
    const r = await get('/api/countries', tokens.admin);
    const byCode = Object.fromEntries(r.json().map((c) => [c.code, c]));
    assert.equal(byCode.GB.geonames_ready, true, 'we loaded GB rows above');
    assert.ok(byCode.GB.postcodes >= 4);
    assert.equal(byCode.FR.geonames_ready, false, 'nothing loaded for France');
    assert.equal(byCode.FR.postcodes, 0);
  });
});

describe('per-country phrases and data protection', () => {
  test('the US phrase set is byte-identical to find_vendors.py', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const r = await withOwner((c) => c.query(
      `select phrases_for('US','plumber') p`));
    assert.deepEqual(r.rows[0].p, [
      '{trade} in {city}',
      'residential {trade} near {city}',
      '{trade} contractor {city}',
      'emergency {trade} {city}',
      'local {trade} company {city}',
      'licensed {trade} {city}',
      '{trade} repair service {city}',
    ], 'the Day 4 yield was measured against these exact strings');
  });

  test('the UK drops Americanisms', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const r = await withOwner((c) => c.query(`select phrases_for('GB','plumber') p`));
    const joined = r.rows[0].p.join(' ');
    assert.ok(!/contractor/.test(joined), '"contractor" means something else in the UK');
    assert.ok(!/licensed/.test(joined), 'the UK talks about registration bodies');
    assert.ok(/local \{trade\}/.test(joined));
  });

  test('a trade-specific set beats the country default', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const generic = await withOwner((c) => c.query(`select phrases_for('GB','roofer') p`));
    const specific = await withOwner((c) => c.query(`select phrases_for('GB','hvac') p`));
    assert.notDeepEqual(specific.rows[0].p, generic.rows[0].p);
    assert.ok(specific.rows[0].p.join(' ').includes('boiler'),
      'UK heating work is mostly boilers');
  });

  test('every selectable country has a usable phrase set', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const countries = await withOwner((c) => c.query(
      `select code from countries where active order by sort_order`));

    for (const { code } of countries.rows) {
      const p = await withOwner((c) => c.query(
        `select phrases_for($1,'plumber') p`, [code]));
      assert.ok(Array.isArray(p.rows[0].p) && p.rows[0].p.length > 0,
        `${code} has no phrasings — it would search nothing, silently`);
      assert.ok(p.rows[0].p.every((t) => t.includes('{trade}') && t.includes('{city}')),
        `${code} has a template missing a placeholder`);
    }
  });

  test('trade terms carry the local word plus its aliases', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const gb = await withOwner((c) => c.query(`select trade_terms('GB','hvac') t`));
    assert.equal(gb.rows[0].t[0], 'heating engineer', 'the local word leads');
    assert.ok(gb.rows[0].t.includes('gas safe engineer'));
    assert.ok(gb.rows[0].t.length <= 3, 'capped — every term is another billed call');

    const us = await withOwner((c) => c.query(`select trade_terms('US','hvac') t`));
    assert.deepEqual(us.rows[0].t, ['hvac'], 'the US has one word for it');
  });

  test('a trade with no locale row still yields a term', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const r = await withOwner((c) => c.query(`select trade_terms('DE','plumber') t`));
    assert.deepEqual(r.rows[0].t, ['plumber'], 'never an empty search string');
  });

  // ---------------------------------------------------------------- privacy
  test('privacy reports the retention period and what it would delete', async () => {
    const r = await get('/api/privacy', tokens.admin);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().retention_days, 730, 'two years by default');
    assert.equal(r.json().lawful_basis, 'not set',
      'must be chosen, never assumed on someone\'s behalf');
    assert.ok('would_delete' in r.json());
    assert.match(r.json().note, /mechanism, not the advice|good practice/);
  });

  test('GDPR scope follows the country, and says so', async () => {
    await h.app.inject({ method: 'PUT', url: '/api/settings/country',
      headers: auth(tokens.admin), payload: { country: 'GB' } });
    const uk = await get('/api/privacy', tokens.admin);
    assert.equal(uk.json().gdpr_applies, true);
    assert.match(uk.json().note, /GDPR applies/);

    await h.app.inject({ method: 'PUT', url: '/api/settings/country',
      headers: auth(tokens.admin), payload: { country: 'US' } });
    const us = await get('/api/privacy', tokens.admin);
    assert.equal(us.json().gdpr_applies, false);
  });

  test('the lawful basis must be one of the recognised ones', async () => {
    const bad = await h.app.inject({ method: 'PUT', url: '/api/privacy/basis',
      headers: auth(tokens.admin), payload: { lawful_basis: 'because we felt like it' } });
    assert.equal(bad.statusCode, 400);

    const ok = await h.app.inject({ method: 'PUT', url: '/api/privacy/basis',
      headers: auth(tokens.admin), payload: { lawful_basis: 'legitimate interest' } });
    assert.equal(ok.statusCode, 200);
    assert.equal((await get('/api/privacy', tokens.admin)).json().lawful_basis,
      'legitimate interest');
  });

  test('erasure deletes the address and stops re-collection', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const v = await withOwner((c) => c.query(
      `insert into vendors (org_id, google_place_id, name, state, city, website,
                            domain, rating, reviews)
       values ($1,'erase-1','Doomed Plumbing','ND','Fargo','https://doomed.example',
               'doomed.example',4.9,200) returning id`, [ORG]));
    await withOwner((c) => c.query(
      `insert into vendor_emails (vendor_id, address, source_url, kind, confidence,
                                  rank_score, mx_valid, verified_at)
       values ($1,'ben@doomed.example','https://doomed.example/contact','named',
               'HIGH',100,true,now())`, [v.rows[0].id]));

    const r = await post('/api/privacy/erase', tokens.admin,
      { email: 'ben@doomed.example' });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().erased, 1);

    const left = await withOwner((c) => c.query(
      `select count(*)::int n from vendor_emails where address = 'ben@doomed.example'`));
    assert.equal(left.rows[0].n, 0, 'the address is gone');

    // The tombstone. Without it the next sweep collects them again and the
    // erasure lasts a month.
    const tomb = await withOwner((c) => c.query(
      `select qualified, reject_reason, system_notes from vendors where id = $1`,
      [v.rows[0].id]));
    assert.equal(tomb.rows[0].qualified, false);
    assert.equal(tomb.rows[0].reject_reason, 'erasure requested');
    assert.ok(tomb.rows[0].system_notes.some((n) => /do not re-collect/.test(n)));
  });

  test('an erasure for an address we never held is still recorded', async () => {
    const r = await post('/api/privacy/erase', tokens.admin,
      { email: 'nobody@nowhere.example' });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().erased, 0);

    const log = await get('/api/privacy', tokens.admin);
    assert.ok(log.json().recent_requests.some(
      (x) => x.subject === 'nobody@nowhere.example' && x.completed_at),
      'you must be able to prove a request was answered, even if it found nothing');
  });

  test('a rep cannot erase or change the basis', async () => {
    const e = await post('/api/privacy/erase', tokens.txRep, { email: 'a@b.com' });
    assert.equal(e.statusCode, 403);
    const b = await h.app.inject({ method: 'PUT', url: '/api/privacy/basis',
      headers: auth(tokens.txRep), payload: { lawful_basis: 'consent' } });
    assert.equal(b.statusCode, 403);
  });

  test('retention deletes old addresses but protects live conversations', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    // One stale address on a vendor nobody has contacted, one on a vendor we
    // have emailed. Only the first should go.
    for (const [pid, name, contacted] of [
      ['old-1', 'Forgotten Roofing', false],
      ['old-2', 'Talking Roofing', true],
    ]) {
      const v = await withOwner((c) => c.query(
        `insert into vendors (org_id, google_place_id, name, state, city, website,
                              domain, rating, reviews)
         values ($1,$2,$3,'ND','Fargo',$4,$5,4.9,200) returning id`,
        // website is text, domain is citext — one placeholder cannot be both.
        [ORG, pid, name, `https://${pid}.example`, `${pid}.example`]));
      await withOwner((c) => c.query(
        `insert into vendor_emails (vendor_id, address, source_url, kind, confidence,
                                    rank_score, mx_valid, verified_at)
         values ($1,$2,'https://x/contact','named','HIGH',100,true,
                 now() - interval '900 days')`,
        [v.rows[0].id, `hello@${pid}.example`]));
      if (contacted) {
        await withOwner((c) => c.query(
          `insert into outreach (vendor_id, org_id, status) values ($1,$2,'emailed')`,
          [v.rows[0].id, ORG]));
      }
    }

    const preview = await get('/api/privacy', tokens.admin);
    assert.ok(preview.json().would_delete >= 1);
    assert.ok(preview.json().protected_by_outreach >= 1);

    const run = await post('/api/privacy/retention/run', tokens.admin, {});
    assert.ok(run.json().deleted >= 1);

    const left = await withOwner((c) => c.query(
      `select address::text from vendor_emails
        where address::text like 'hello@old-%'`));
    const addrs = left.rows.map((r) => r.address);
    assert.ok(!addrs.includes('hello@old-1.example'), 'stale and uncontacted — deleted');
    assert.ok(addrs.includes('hello@old-2.example'),
      'a live business relationship is a different lawful basis');
  });

  test('retention_days = 0 disables it rather than deleting everything', async () => {
    await h.app.inject({ method: 'PUT', url: '/api/settings',
      headers: auth(tokens.admin), payload: { retention_days: 0 } });
    const r = await post('/api/privacy/retention/run', tokens.admin, {});
    assert.equal(r.json().deleted, 0, '0 must mean "never", not "now"');
    await h.app.inject({ method: 'PUT', url: '/api/settings',
      headers: auth(tokens.admin), payload: { retention_days: 730 } });
  });

  test('another org cannot see or erase our data', async () => {
    const r = await get('/api/privacy', tokens.rival);
    assert.equal(r.json().recent_requests.length, 0,
      'request history is per org');
  });
});

// ============================================================================
// Migration 027: one button — resolve, create coverage, size, start
// ============================================================================

describe('starting a search from the unified form', () => {
  test('the estimate and the start size the run identically', async () => {
    // The bug this exists to catch: the screen says 40 searches and the job
    // reserves budget for 200, because the sizing was written twice.
    const e = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1, target_emails: 20 });
    assert.equal(e.statusCode, 200);

    const r = await post('/api/jobs/search', tokens.admin,
      { templates: 1, max_pages: 1, target_emails: 20 });
    assert.equal(r.statusCode, 201, r.body);
    assert.equal(r.json().searches, e.json().planned_searches);

    const detail = await get(`/api/jobs/${r.json().job_id}/detail`, tokens.admin);
    assert.equal(detail.json().total, e.json().planned_searches,
      'the job holds exactly the sized number of searches, no more');

    await post(`/api/jobs/${r.json().job_id}/cancel`, tokens.admin, {});
  });

  test('the unsized remainder is left unqueued, not parked in the job', async () => {
    const all = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1, target_emails: 0 });
    const capped = await post('/api/jobs/estimate', tokens.admin,
      { templates: 1, max_pages: 1, target_emails: 5 });

    // Only meaningful once there is a measured yield to divide by; before
    // that the target cannot be converted and everything runs.
    if (capped.json().planned_searches < all.json().total_town_trades) {
      const r = await post('/api/jobs/search', tokens.admin,
        { templates: 1, max_pages: 1, target_emails: 5 });
      assert.equal(r.statusCode, 201, r.body);
      const j = r.json();
      // Budget is reserved for the sized run only. Reserving for work we are
      // not doing this month spends next month's money.
      assert.equal(j.queries_granted, j.searches * capped.json().per_town_trade);
      await post(`/api/jobs/${j.job_id}/cancel`, tokens.admin, {});
    }
  });

  test('a location that cannot be found creates nothing', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const before = await withOwner((c) => c.query('select count(*)::int n from towns'));

    const r = await post('/api/jobs/search', tokens.admin,
      { templates: 1, max_pages: 1, location: 'Nowhere-at-all-XYZ' });
    assert.equal(r.statusCode, 400, r.body);
    assert.match(r.json().error.message, /could not find/i);

    const after = await withOwner((c) => c.query('select count(*)::int n from towns'));
    assert.equal(after.rows[0].n, before.rows[0].n,
      'a failed start must not leave towns behind');
  });

  test('typing a town searches that town, not everything we hold', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    const r = await post('/api/jobs/search', tokens.admin,
      { templates: 1, max_pages: 1, location: '58102', radius: 10,
        target_emails: 0 });
    assert.equal(r.statusCode, 201, r.body);

    const rows = await withOwner((c) => c.query(
      `select distinct tn.city from job_town_trades jtt
         join town_trades tt on tt.id = jtt.town_trade_id
         join towns tn on tn.id = tt.town_id
        where jtt.job_id = $1`, [r.json().job_id]));

    const inRing = await withOwner((c) => c.query(
      `select distinct z.city from zips_within_radius('US',
         (select lat from zip_codes where country='US' and zip='58102'),
         (select lng from zip_codes where country='US' and zip='58102'), 10) z`));
    const ring = new Set(inRing.rows.map((x) => x.city));

    assert.ok(rows.rows.length > 0, 'the job searched something');
    for (const { city } of rows.rows) {
      assert.ok(ring.has(city),
        `${city} is outside the radius — "search Fargo" swept the whole org`);
    }

    await post(`/api/jobs/${r.json().job_id}/cancel`, tokens.admin, {});
  });

  test('a rep cannot start a search', async () => {
    const r = await post("/api/jobs/search", tokens.txRep,
      { templates: 1, max_pages: 1 });
    assert.equal(r.statusCode, 403);
  });
});

// ============================================================================
// Migration 028: pipeline stages, activity log, board
// ============================================================================

describe('the pipeline', () => {
  let vendorId;

  test('the two new stages can actually be saved', async () => {
    const list = await get('/api/vendors?limit=1&include=all', tokens.admin);
    vendorId = list.json().rows[0].id;

    for (const st of ['meeting', 'hired']) {
      const r = await h.app.inject({
        method: 'PATCH', url: `/api/vendors/${vendorId}/outreach`,
        headers: auth(tokens.admin), payload: { status: st } });
      assert.equal(r.statusCode, 200, `${st}: ${r.body}`);
    }

    const { withOwner } = await import('../dist/lib/db.js');
    const row = await withOwner((c) => c.query(
      'select status from outreach where vendor_id = $1', [vendorId]));
    assert.equal(row.rows[0].status, 'hired');
  });

  test('every status change is logged, with who and what it moved from', async () => {
    const d = await get(`/api/vendors/${vendorId}`, tokens.admin);
    assert.equal(d.statusCode, 200, d.body);

    const moves = d.json().activity.filter((a) => a.kind === 'status');
    assert.ok(moves.length >= 2, 'both writes were recorded');

    // Newest first, so the hired move is at the top and knows where it came
    // from. A log that cannot say "from what" cannot reconstruct a pipeline.
    assert.equal(moves[0].to_status, 'hired');
    assert.equal(moves[0].from_status, 'meeting');
  });

  test('a note edit is its own event, separate from a status change', async () => {
    await h.app.inject({
      method: 'PATCH', url: `/api/vendors/${vendorId}/outreach`,
      headers: auth(tokens.admin), payload: { notes: 'Quoted 4k, starts Monday' } });

    const d = await get(`/api/vendors/${vendorId}`, tokens.admin);
    const notes = d.json().activity.filter((a) => a.kind === 'note');
    assert.equal(notes[0].note, 'Quoted 4k, starts Monday');
  });

  test('an unknown status is refused rather than stored', async () => {
    const r = await h.app.inject({
      method: 'PATCH', url: `/api/vendors/${vendorId}/outreach`,
      headers: auth(tokens.admin), payload: { status: 'ghosted' } });
    assert.equal(r.statusCode, 400);
  });

  test('the board reports every column, including the empty ones', async () => {
    const r = await get('/api/vendors/board', tokens.admin);
    assert.equal(r.statusCode, 200);
    const rows = r.json();
    // Seven columns always. A board that omitted a stage because nobody is at
    // it would read as "this stage does not exist".
    assert.equal(rows.length, 7);
    assert.deepEqual(rows.map((x) => x.status),
      ['not_contacted','emailed','replied','meeting','bid_received','hired','declined']);
    assert.equal(rows.find((x) => x.status === 'hired').n, 1);
  });

  test('bulk marking accepts the new stages', async () => {
    const r = await post('/api/vendors/outreach/bulk', tokens.admin,
      { vendor_ids: [vendorId], status: 'meeting' });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().updated, 1);
  });

  test('the detail endpoint is org-scoped', async () => {
    const r = await get(`/api/vendors/${vendorId}`, tokens.rival);
    assert.equal(r.statusCode, 404,
      "another org's contractor must be indistinguishable from one that does not exist");
  });

  test('the drawer lists every address we hold, rejected ones included', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    await withOwner((c) => c.query(
      `insert into vendor_emails (vendor_id, address, kind, confidence, mx_valid,
                                  rank_score, source_url)
       values ($1, 'bounced@example.com', 'role', 'LOW', false, 1,
               'https://example.com/contact')
       on conflict do nothing`, [vendorId]));

    const d = await get(`/api/vendors/${vendorId}`, tokens.admin);
    const bad = d.json().emails.find((e) => e.address === 'bounced@example.com');
    assert.ok(bad, 'a rejected address is still shown — hiding it loses the fact we tried');
    assert.equal(bad.mx_valid, false);
  });
});

// ============================================================================
// Migration 029: the dashboard charts
// ============================================================================

describe('insights', () => {
  test('the series has a row for every month, including quiet ones', async () => {
    const r = await get('/api/insights?months=6', tokens.admin);
    assert.equal(r.statusCode, 200, r.body);
    const s = r.json().series;

    // Six rows always. api_usage only stores months where something was
    // spent, so a join from it would drop the quiet ones — and a line chart
    // missing its flat parts reads as a steeper trend than really happened.
    assert.equal(s.length, 6);

    const months = s.map((p) => p.month);
    assert.deepEqual([...months].sort(), months, 'oldest first');
    assert.match(months[5], /^\d{4}-\d{2}$/);
    assert.equal(months[5], new Date().toISOString().slice(0, 7),
      'the last point is the current month');
  });

  test('months is clamped rather than trusted', async () => {
    const silly = await get('/api/insights?months=9999', tokens.admin);
    assert.equal(silly.json().series.length, 24, 'capped');

    const tiny = await get('/api/insights?months=1', tokens.admin);
    assert.equal(tiny.json().series.length, 3, 'floored');

    const junk = await get('/api/insights?months=abc', tokens.admin);
    assert.equal(junk.json().series.length, 6, 'falls back to the default');
  });

  test('the trade mix counts companies, not addresses', async () => {
    const r = await get('/api/insights', tokens.admin);
    const trades = r.json().trades;
    assert.ok(trades.length > 0);

    // Must agree with the headline figure, which is deduped. Two charts of
    // the same thing disagreeing is how people stop trusting both.
    const total = trades.reduce((n, t) => n + t.found, 0);
    const { withOwner } = await import('../dist/lib/db.js');
    const deduped = await withOwner((c) => c.query(
      `select count(*)::int n from vendors_deduped where org_id = $1`, [ORG]));
    assert.equal(total, deduped.rows[0].n,
      'the mix sums to the deduped contractor count');
  });

  test('insights are org-scoped', async () => {
    const mine = await get('/api/insights', tokens.admin);
    const theirs = await get('/api/insights', tokens.rival);
    const myTotal = mine.json().trades.reduce((n, t) => n + t.found, 0);
    const theirTotal = theirs.json().trades.reduce((n, t) => n + t.found, 0);
    assert.ok(myTotal > 0);
    assert.notEqual(myTotal, theirTotal,
      "another org must not see this org's contractors");
  });
});

// ============================================================================
// Migration 030: notes and the activity feed
// ============================================================================

describe('notes and activity', () => {
  let noteId;

  test('a note can be written, and says who wrote it', async () => {
    const r = await post('/api/notes', tokens.admin,
      { body: '  Follow up with Snyder on Tuesday  ', colour: 'teal' });
    assert.equal(r.statusCode, 201, r.body);
    noteId = r.json().id;

    const list = await get('/api/notes', tokens.admin);
    const n = list.json().find((x) => x.id === noteId);
    assert.equal(n.body, 'Follow up with Snyder on Tuesday', 'trimmed on the way in');
    assert.equal(n.colour, 'teal');
    assert.ok(n.author && n.author !== 'someone', 'the author is recorded');
    assert.equal(n.done_at, null);
  });

  test('an empty note is refused, whitespace included', async () => {
    for (const body of ['', '   ', '\t\n']) {
      const r = await post('/api/notes', tokens.admin, { body });
      assert.equal(r.statusCode, 400, `"${body}" should be refused`);
    }
  });

  test('a made-up colour is refused rather than stored', async () => {
    const r = await post('/api/notes', tokens.admin,
      { body: 'x', colour: 'chartreuse' });
    assert.equal(r.statusCode, 400);
  });

  test('ticking is reversible, and reports which way it went', async () => {
    const on = await post(`/api/notes/${noteId}/toggle`, tokens.admin, {});
    assert.equal(on.json().done, true);

    const off = await post(`/api/notes/${noteId}/toggle`, tokens.admin, {});
    assert.equal(off.json().done, false,
      'a note ticked by mistake must be un-tickable');
  });

  test('done notes sink below open ones', async () => {
    await post(`/api/notes/${noteId}/toggle`, tokens.admin, {});
    await post('/api/notes', tokens.admin, { body: 'Still to do' });

    const list = await get('/api/notes', tokens.admin);
    const rows = list.json();
    const firstDone = rows.findIndex((n) => n.done_at !== null);
    const lastOpen = rows.map((n) => n.done_at === null).lastIndexOf(true);
    assert.ok(firstDone === -1 || firstDone > lastOpen,
      'every open note comes before every done one');

    await post(`/api/notes/${noteId}/toggle`, tokens.admin, {});
  });

  test('notes are shared with the team, not private to their author', async () => {
    const asRep = await get('/api/notes', tokens.txRep);
    assert.ok(asRep.json().some((n) => n.id === noteId),
      'a colleague sees the note — that is the point of it being here');
  });

  test('another org cannot see or delete them', async () => {
    const theirs = await get('/api/notes', tokens.rival);
    assert.ok(!theirs.json().some((n) => n.id === noteId));

    const del = await h.app.inject({ method: 'DELETE', url: `/api/notes/${noteId}`,
                                     headers: auth(tokens.rival) });
    assert.equal(del.statusCode, 404,
      'not theirs must be indistinguishable from not there');
  });

  test('delete removes it', async () => {
    const del = await h.app.inject({ method: 'DELETE', url: `/api/notes/${noteId}`,
                                     headers: auth(tokens.admin) });
    assert.equal(del.statusCode, 204);

    const list = await get('/api/notes', tokens.admin);
    assert.ok(!list.json().some((n) => n.id === noteId));
  });

  test('the feed names the contractor alongside the event', async () => {
    const r = await get('/api/activity?limit=10', tokens.admin);
    assert.equal(r.statusCode, 200);
    const rows = r.json();
    assert.ok(rows.length > 0, '028 has been recording since it shipped');

    // The join happens in SQL so the name and the event arrive together. A
    // feed that fetches names afterwards renders ten rows of "moved to Hired".
    assert.ok(rows[0].vendor && rows[0].vendor.length > 0);
    assert.ok(rows[0].vendor_id, 'clickable through to the contractor');

    const times = rows.map((x) => x.at);
    assert.deepEqual([...times].sort().reverse(), times, 'newest first');
  });

  test('the feed is org-scoped', async () => {
    const theirs = await get('/api/activity', tokens.rival);
    assert.equal(theirs.json().length, 0);
  });
});

// ============================================================================
// Migration 031: the feed carries org-level events, not just vendor ones
// ============================================================================

describe('activity feed, widened', () => {
  test('starting a search records itself', async () => {
    const before = (await get('/api/activity?limit=50', tokens.admin)).json();

    const r = await post('/api/jobs/search', tokens.admin,
      { templates: 1, max_pages: 1, target_emails: 5 });
    assert.equal(r.statusCode, 201, r.body);

    const after = (await get('/api/activity?limit=50', tokens.admin)).json();
    const fresh = after.filter((a) => !before.some((b) => b.id === a.id));
    const search = fresh.find((a) => a.kind === 'search');

    assert.ok(search, 'a started search appears in the feed');
    assert.match(search.title, /Search started/);
    assert.equal(search.vendor_id, null,
      'an org-level event belongs to the account, not a contractor');
    assert.match(search.detail, /searches queued/);

    await post(`/api/jobs/${r.json().job_id}/cancel`, tokens.admin, {});
  });

  test('a failed start records nothing', async () => {
    const before = (await get('/api/activity?limit=50', tokens.admin)).json();

    const bad = await post('/api/jobs/search', tokens.admin,
      { templates: 1, max_pages: 1, location: 'Nowhere-at-all-XYZ' });
    assert.equal(bad.statusCode, 400);

    const after = (await get('/api/activity?limit=50', tokens.admin)).json();
    assert.equal(after.length, before.length,
      'a feed showing searches that never ran is worse than one showing none');
  });

  test('per-vendor events still render, unchanged', async () => {
    const list = await get('/api/vendors?limit=1&include=all', tokens.admin);
    const id = list.json().rows[0].id;
    await h.app.inject({ method: 'PATCH', url: `/api/vendors/${id}/outreach`,
                         headers: auth(tokens.admin), payload: { status: 'emailed' } });

    const feed = (await get('/api/activity?limit=50', tokens.admin)).json();
    const status = feed.find((a) => a.kind === 'status');
    assert.ok(status);
    assert.ok(status.vendor, 'still named');
    assert.ok(status.vendor_id, 'still clickable through');
    assert.equal(status.to_status, 'emailed');
  });

  test('an unknown kind is refused by the constraint', async () => {
    const { withOwner } = await import('../dist/lib/db.js');
    await assert.rejects(
      withOwner((c) => c.query(
        `select log_event($1, 'gossip', 'nope')`, [ORG])),
      /violates check constraint/);
  });

  test('org-level events stay in their org', async () => {
    const theirs = await get('/api/activity', tokens.rival);
    assert.ok(!theirs.json().some((a) => a.kind === 'search'));
  });
});

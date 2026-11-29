/**
 * The crawler against a fake web.
 *
 * Every fetch is recorded, so the expensive behaviours — how many pages a
 * vendor costs, whether the HIGH-confidence early exit fires, whether MX is
 * cached — are measured rather than assumed. Those numbers ARE the cost model.
 */
import { test, before, after, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.mjs';

let h, runCrawl, withOwner;
const ORG = '11111111-1111-1111-1111-111111111111';

/** A fake internet. `sites` maps "domain/path" -> html. */
function fakeWeb(sites, { status = 200, contentType = 'text/html' } = {}) {
  const fetched = [];
  const fn = async (url) => {
    fetched.push(url);
    const u = new URL(url);
    const key = u.host + (u.pathname === '/' ? '' : u.pathname);
    const html = sites[key];
    if (html === undefined) return { status: 404, headers: new Map(), text: async () => '' };
    return {
      status,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? contentType : null) },
      text: async () => html,
    };
  };
  fn.fetched = fetched;
  fn.pagesFor = (host) => fetched.filter((u) => u.includes(host)).length;
  return fn;
}

async function seedVendor(db, { name, domain, rating = 4.8, reviews = 100 }) {
  const id = `v-${Math.random().toString(36).slice(2, 10)}`;
  await db.exec(`
    insert into search_jobs (id, org_id, status, created_by)
    select '00000000-0000-0000-0000-0000000000aa','${ORG}','running',null
     where not exists (select 1 from search_jobs
                        where id='00000000-0000-0000-0000-0000000000aa');
    insert into vendors (org_id, google_place_id, name, state, website, domain, rating, reviews)
    values ('${ORG}','${id}','${name}','MN','https://${domain}','${domain}',${rating},${reviews});
    insert into crawl_queue (job_id, vendor_id, host, pri_rating, pri_reviews)
    select '00000000-0000-0000-0000-0000000000aa', v.id, '${domain}', ${rating}, ${reviews}
      from vendors v where v.google_place_id='${id}';
  `);
}

const alwaysMx = async () => true;
const neverMx = async () => false;

before(async () => {
  h = await startHarness();
  ({ runCrawl } = await import('../dist/worker/crawl.js'));
  ({ withOwner } = await import('../dist/lib/db.js'));
});
after(async () => { await h.stop(); });
beforeEach(async () => {
  await h.db.exec(`delete from crawl_queue; delete from vendor_emails;
                   delete from vendors; delete from search_jobs; delete from mx_cache;`);
});

const opts = (extra) => ({ orgId: ORG, hostDelayMs: 0, concurrency: 4,
                           mxLookup: alwaysMx, ...extra });

describe('the HIGH-confidence early exit', () => {
  test('a named address on page 1 stops the crawl immediately', async () => {
    await seedVendor(h.db, { name: 'Acme', domain: 'acme.com' });
    const web = fakeWeb({ 'acme.com': '<a href="mailto:dave@acme.com">Dave</a>' });
    const r = await runCrawl(opts({ fetchFn: web }));

    assert.equal(web.pagesFor('acme.com'), 1, 'HIGH on the homepage must not fetch /contact');
    assert.equal(r.withEmail, 1);
    assert.deepEqual(r.byConfidence, { HIGH: 1 });
  });

  test('a role-only site walks ALL 14 paths — this is the dominant cost', async () => {
    await seedVendor(h.db, { name: 'RoleOnly', domain: 'roleonly.com' });
    const web = fakeWeb({ 'roleonly.com': '<p>info@roleonly.com</p>' });
    const r = await runCrawl(opts({ fetchFn: web }));

    assert.equal(web.pagesFor('roleonly.com'), 14,
      'v3 keeps looking for a HIGH address; most contractors publish only info@');
    assert.equal(r.byConfidence.MEDIUM, 1);
    assert.equal(r.pagesFetched, 14);
  });

  test('a HIGH address on a later page stops there, not at the end', async () => {
    await seedVendor(h.db, { name: 'Mixed', domain: 'mixed.com' });
    const web = fakeWeb({
      'mixed.com': '<p>info@mixed.com</p>',
      'mixed.com/contact': '<p>info@mixed.com</p>',
      'mixed.com/contact-us': '<a href="mailto:sarah@mixed.com">Sarah</a>',
    });
    const r = await runCrawl(opts({ fetchFn: web }));
    assert.equal(web.pagesFor('mixed.com'), 3, 'stops on the page that yields HIGH');
    assert.equal(r.byConfidence.HIGH, 1);
  });
});

describe('what gets stored', () => {
  test('addresses carry provenance, kind, confidence and rank', async () => {
    await seedVendor(h.db, { name: 'Acme', domain: 'acme.com' });
    const web = fakeWeb({
      'acme.com': '<p>nothing here</p>',
      'acme.com/contact': '<a href="mailto:dave@acme.com">D</a> info@acme.com',
    });
    await runCrawl(opts({ fetchFn: web }));

    const rows = await withOwner((c) => c.query(
      `select address, kind, confidence, rank_score, source_url, mx_valid
         from vendor_emails order by rank_score desc`));
    assert.equal(rows.rows.length, 2);
    assert.deepEqual(rows.rows[0], {
      address: 'dave@acme.com', kind: 'named', confidence: 'HIGH', rank_score: 100,
      source_url: 'https://acme.com/contact', mx_valid: true });
    assert.equal(rows.rows[1].confidence, 'MEDIUM');
    assert.ok(rows.rows.every((r) => r.source_url), 'source_url is NOT NULL by design');
  });

  test('at most three addresses per vendor', async () => {
    await seedVendor(h.db, { name: 'Many', domain: 'many.com' });
    const web = fakeWeb({ 'many.com':
      'a1@many.com b2@many.com c3@many.com d4@many.com e5@many.com' });
    await runCrawl(opts({ fetchFn: web }));
    const n = await withOwner((c) => c.query('select count(*)::int n from vendor_emails'));
    assert.ok(n.rows[0].n <= 3, `stored ${n.rows[0].n}`);
  });

  test('a site with no address is marked contact-form-only, with the URL', async () => {
    await seedVendor(h.db, { name: 'Form', domain: 'form.com' });
    const web = fakeWeb({ 'form.com': '<p>call us</p>',
                          'form.com/contact': '<form>no email</form>' });
    const r = await runCrawl(opts({ fetchFn: web }));
    assert.equal(r.formOnly, 1);
    assert.equal(r.withEmail, 0);
    const v = await withOwner((c) => c.query('select system_notes from vendors'));
    assert.match(v.rows[0].system_notes.join(' '), /NO EMAIL PUBLISHED - contact form/);
  });

  test('a vendor with no website costs zero fetches', async () => {
    await h.db.exec(`
      insert into search_jobs (id,org_id,status) values
        ('00000000-0000-0000-0000-0000000000bb','${ORG}','running');
      insert into vendors (org_id,google_place_id,name,state) values ('${ORG}','nw','No Web','MN');
      insert into crawl_queue (job_id,vendor_id,host)
      select '00000000-0000-0000-0000-0000000000bb', id, '' from vendors where google_place_id='nw';`);
    const web = fakeWeb({});
    const r = await runCrawl(opts({ fetchFn: web }));
    assert.equal(web.fetched.length, 0);
    assert.equal(r.formOnly, 1);
  });
});

describe('MX is the only genuine bounce guard', () => {
  test('an address whose domain has no MX is dropped, and the reason recorded', async () => {
    await seedVendor(h.db, { name: 'Dead', domain: 'dead.com' });
    const web = fakeWeb({ 'dead.com': '<a href="mailto:dave@dead.com">D</a>' });
    const r = await runCrawl(opts({ fetchFn: web, mxLookup: neverMx }));

    assert.equal(r.emailsStored, 0);
    assert.equal(r.mxDropped, 1);
    assert.ok(Object.keys(r.rejections).some((k) => /no MX/.test(k)));
    const n = await withOwner((c) => c.query('select count(*)::int n from vendor_emails'));
    assert.equal(n.rows[0].n, 0, 'a bouncing address must never be stored');
  });

  test('MX results are cached per domain, in the database', async () => {
    await seedVendor(h.db, { name: 'A', domain: 'shared.com' });
    await seedVendor(h.db, { name: 'B', domain: 'shared.com' });
    let lookups = 0;
    const counting = async () => { lookups++; return true; };
    const web = fakeWeb({ 'shared.com': '<a href="mailto:dave@shared.com">D</a>' });
    await runCrawl(opts({ fetchFn: web, mxLookup: counting, concurrency: 1 }));

    assert.equal(lookups, 1, 'two vendors on one domain must cost one DNS lookup');
    const cached = await withOwner((c) => c.query('select domain, mx_valid from mx_cache'));
    assert.equal(cached.rows.length, 1);
    assert.equal(cached.rows[0].domain, 'shared.com');
  });

  test('a cached result survives a restart', async () => {
    await seedVendor(h.db, { name: 'C', domain: 'cached.com' });
    const web = fakeWeb({ 'cached.com': '<a href="mailto:x1@cached.com">x</a>' });
    await runCrawl(opts({ fetchFn: web, mxLookup: async () => true }));

    await h.db.exec(`update crawl_queue set status='pending'`);
    let called = 0;
    await runCrawl(opts({ fetchFn: web, mxLookup: async () => { called++; return true; } }));
    assert.equal(called, 0, 'the second run must read mx_cache, not DNS');
  });
});

describe('hostile websites do not break the run', () => {
  test('404s, non-HTML and timeouts are skipped without failing the vendor', async () => {
    await seedVendor(h.db, { name: 'Hostile', domain: 'hostile.com' });
    const web = fakeWeb({ 'hostile.com': 'PKbinary' }, { contentType: 'application/pdf' });
    const r = await runCrawl(opts({ fetchFn: web }));
    assert.equal(r.formOnly, 1, 'non-HTML is treated as empty, not as an error');
    assert.equal(r.emailsStored, 0);
  });

  test('a fetch that throws is treated as an empty page', async () => {
    await seedVendor(h.db, { name: 'Boom', domain: 'boom.com' });
    const throwing = async () => { throw new Error('ECONNRESET'); };
    const r = await runCrawl(opts({ fetchFn: throwing }));
    assert.equal(r.sitesCrawled, 1);
    assert.equal(r.formOnly, 1);
  });

  test('one broken site does not stop the others', async () => {
    await seedVendor(h.db, { name: 'Good', domain: 'good.com' });
    await seedVendor(h.db, { name: 'Bad', domain: 'bad.com' });
    const web = async (url) => {
      if (url.includes('bad.com')) throw new Error('nope');
      return { status: 200, headers: { get: () => 'text/html' },
               text: async () => '<a href="mailto:dave@good.com">D</a>' };
    };
    const r = await runCrawl(opts({ fetchFn: web }));
    assert.equal(r.sitesCrawled, 2);
    assert.equal(r.withEmail, 1);
  });
});

describe('the queue is drained safely', () => {
  test('best-first: the highest-rated vendor is crawled first', async () => {
    await seedVendor(h.db, { name: 'Low',  domain: 'low.com',  rating: 4.3, reviews: 20 });
    await seedVendor(h.db, { name: 'High', domain: 'high.com', rating: 5.0, reviews: 500 });
    const web = fakeWeb({ 'low.com': '', 'high.com': '' });
    await runCrawl(opts({ fetchFn: web, concurrency: 1 }));
    assert.match(web.fetched[0], /high\.com/, 'the job stops when the target is met — order decides who lands');
  });

  test('a crawled row is not crawled again', async () => {
    await seedVendor(h.db, { name: 'Once', domain: 'once.com' });
    const web = fakeWeb({ 'once.com': '<a href="mailto:dave@once.com">D</a>' });
    await runCrawl(opts({ fetchFn: web }));
    const before = web.fetched.length;
    const r = await runCrawl(opts({ fetchFn: web }));
    assert.equal(web.fetched.length, before, 'no re-fetching');
    assert.equal(r.sitesCrawled, 0);
  });
});

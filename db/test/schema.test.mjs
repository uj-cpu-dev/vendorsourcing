import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const HERE = dirname(fileURLToPath(import.meta.url));
const MIGDIR = join(HERE, '..', 'migrations');
const FIXTURE = join(HERE, 'fixture.sql');
const db = await PGlite.create({ extensions: { citext } });
for (const f of fs.readdirSync(MIGDIR).sort()) await db.exec(fs.readFileSync(join(MIGDIR, f),'utf8'));
await db.exec(fs.readFileSync(FIXTURE,'utf8'));
const ORG='11111111-1111-1111-1111-111111111111', ADMIN='22222222-2222-2222-2222-222222222222';
const q=async(s,p)=> (await db.query(s,p)).rows;
let pass=0, fail=0;
const check=(name,cond,detail='')=>{ (cond?pass++:fail++); console.log(`  ${cond?'PASS':'FAIL'}  ${name}${detail?'  '+detail:''}`); };

console.log('\n--- resolve_place ---');
let r=await q("select * from resolve_place('98022')");
check('ZIP 98022 -> Enumclaw WA', r[0]?.city==='Enumclaw'&&r[0]?.state_code==='WA', JSON.stringify(r[0]));
r=await q("select * from resolve_place('Enumclaw, WA')");
check('"Enumclaw, WA" resolves', r[0]?.city==='Enumclaw');
r=await q("select * from resolve_place('Enumclaw WA')");
check('"Enumclaw WA" (no comma) resolves', r[0]?.city==='Enumclaw');
r=await q("select * from resolve_place('Nowhere, ZZ')");
check('unresolvable returns 0 rows (not an error)', r.length===0);

console.log('\n--- estimate_coverage (preview before commit) ---');
r=await q("select * from estimate_coverage($1,'56560')",[ORG]);
check('preview for Moorhead', r[0]?.new_towns>0,
  `${r[0]?.new_towns} towns, ${r[0]?.new_town_trades} town-trades, ${r[0]?.queries} queries, ${r[0]?.months_of_free_budget} months, $${r[0]?.cost_if_rushed} if rushed`);

console.log('\n--- add_coverage: BORDER MARKETS (the Day 4 gate) ---');
await q("select add_coverage($1,'56560',25,$2)",[ORG,ADMIN]);
r=await q("select city,state_code,allowed_states from towns where org_id=$1 order by city",[ORG]);
const moor=r.find(x=>x.city==='Moorhead');
check('Moorhead allowed_states = {MN,ND}', JSON.stringify(moor?.allowed_states)===JSON.stringify(['MN','ND']), JSON.stringify(moor?.allowed_states));
check('Fargo ND pulled into a MN anchor', r.some(x=>x.city==='Fargo'&&x.state_code==='ND'));
check('West Fargo ND included', r.some(x=>x.city==='West Fargo'));
check('Valley City ND (~63mi) EXCLUDED', !r.some(x=>x.city==='Valley City'));

await q("select add_coverage($1,'75501',25,$2)",[ORG,ADMIN]);
r=await q("select city,state_code,allowed_states from towns where org_id=$1 and city like 'Texarkana%'",[ORG]);
check('Texarkana TX allowed_states = {AR,TX}', JSON.stringify(r.find(x=>x.state_code==='TX')?.allowed_states)===JSON.stringify(['AR','TX']), JSON.stringify(r.find(x=>x.state_code==='TX')?.allowed_states));
check('Texarkana AR side captured', r.some(x=>x.state_code==='AR'));
let nash=await q("select 1 from towns where org_id=$1 and city='Nashville'",[ORG]);
check('Nashville AR (~37mi) EXCLUDED', nash.length===0);

console.log('\n--- idempotency ---');
const before=(await q("select count(*)::int n from towns where org_id=$1",[ORG]))[0].n;
await q("select add_coverage($1,'56560',25,$2)",[ORG,ADMIN]);
const after=(await q("select count(*)::int n from towns where org_id=$1",[ORG]))[0].n;
check('re-running add_coverage adds nothing', before===after, `${before} -> ${after}`);

console.log('\n--- queue seeding ---');
const towns=(await q("select count(*)::int n from towns where org_id=$1",[ORG]))[0].n;
const tt=(await q("select count(*)::int n from town_trades where org_id=$1",[ORG]))[0].n;
check('town_trades = towns x 20 trades', tt===towns*20, `${towns} towns x 20 = ${tt}`);

console.log('\n--- property priority ---');
await q(`insert into properties (org_id,city,state_code,zip,external_ref)
         select $1,'Texarkana','TX','75501','p'||g from generate_series(1,40) g`,[ORG]);
await q("select refresh_property_counts($1)",[ORG]);
r=await q("select city,state_code,population,property_count,priority from towns where org_id=$1 order by priority desc limit 3",[ORG]);
check('40 homes lifts Texarkana TX above bigger Fargo', r[0].city==='Texarkana'&&r[0].state_code==='TX',
  r.map(x=>`${x.city} ${x.state_code}(pop ${x.population}, homes ${x.property_count}, pri ${x.priority})`).join(' | '));
let one=await q("select town_priority(9999999,1) a, town_priority(0,0) b");
check('REGRESSION: 1 home in a hamlet beats a 10M-person city with none',
  BigInt(one[0].a) > BigInt(9999999), `pri(pop 9.99M, 1 home)=${one[0].a}`);
let ov=await q("select town_priority(500000,24000) a");
check('REGRESSION: 24,000 homes does not overflow', BigInt(ov[0].a) > 0n, `pri=${ov[0].a}`);
let tt2=await q("select priority from town_trades where org_id=$1 order by priority desc limit 1",[ORG]);
check('town_trades priority mirrors towns after refresh', BigInt(tt2[0].priority) > 10000000n, `${tt2[0].priority}`);

console.log('\n--- budget ledger ---');
let g=(await q("select reserve_query_budget($1,300) g",[ORG]))[0].g;
check('grants 300 of 1000', g===300);
g=(await q("select reserve_query_budget($1,900) g",[ORG]))[0].g;
check('caps second grant at remaining 700', g===700, `granted ${g}`);
g=(await q("select reserve_query_budget($1,50) g",[ORG]))[0].g;
check('returns 0 once exhausted', g===0);
await q("select release_query_budget($1,1000)",[ORG]);
g=(await q("select queries_used from api_usage where org_id=$1",[ORG]))[0].queries_used;
check('release returns budget to the month', g===0, `used=${g}`);

console.log('\n--- start_sweep_job respects budget ---');
let job=(await q("select * from start_sweep_job($1,$2,2)",[ORG,ADMIN]))[0];
const claimed=(await q("select count(*)::int n from job_town_trades where job_id=$1",[job.id]))[0].n;
check('job never claims more than budget covers', claimed <= job.queries_granted/2,
  `granted ${job.queries_granted} queries / 2 templates -> claimed ${claimed} town-trades (queue has ${tt})`);
check('budget ledger matches the grant', (await q("select queries_used from api_usage where org_id=$1",[ORG]))[0].queries_used===job.queries_granted);

console.log('\n--- claim + finish round trip ---');
let c=(await q("select * from claim_next_town_trade($1)",[job.id]))[0];
check('claim returns town, trade and templates', !!c && c.templates.length===7,
  `${c?.city}, ${c?.state_code} / ${c?.trade_label} / allowed=${JSON.stringify(c?.allowed_states)}`);
await q("select finish_town_trade($1,$2,2,2,18,9)",[job.id,c.job_tt_id]);
r=(await q("select status,templates_used,qualified_found from town_trades where id=$1",[c.town_trade_id]))[0];
check("2-of-7 templates leaves status 'deferred'", r.status==='deferred'&&r.templates_used===2, JSON.stringify(r));
r=(await q("select queries_spent,counts from search_jobs where id=$1",[job.id]))[0];
check('job counters folded', r.queries_spent===2 && r.counts.town_trades_done===1, JSON.stringify(r.counts));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);

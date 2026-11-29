-- ============================================================================
-- 025  Per-country search phrases, and data protection
--
-- Two things, both consequences of operating outside the US.
--
-- PHRASES. The seven templates are ported verbatim from find_vendors.py and
-- are written in American English: "licensed {trade}", "{trade} contractor".
-- "Licensed plumber London" is not how anyone in Britain searches, and
-- "contractor" means a different thing there. Each country gets its own set,
-- falling back to the US ones so a country nobody has written phrases for
-- still works.
--
-- DATA PROTECTION. The moment we hold a UK, Irish or EU contractor's email
-- address, UK GDPR / GDPR applies to it. That is not a checkbox — it is a
-- retention period, a stated lawful basis, and a way to honour an erasure
-- request. All three are implemented here, and none of them is advice: the
-- defaults are conservative and the text says who has to make the call.
-- ============================================================================

-- ------------------------------------------------------------- phrase sets
create table query_phrases (
  country     char(2) not null references countries(code) on delete cascade,
  -- NULL trade_key = the country's default set. A specific key overrides it,
  -- for the trades where the generic phrasing reads badly.
  trade_key   text,
  templates   text[] not null,
  note        text
);

-- A unique INDEX, not a primary key: Postgres allows an expression in the
-- former and not the latter, and the expression is the point — NULL trade_key
-- means "the country default", and two NULLs must collide.
create unique index query_phrases_key
  on query_phrases (country, coalesce(trade_key, ''));

alter table query_phrases enable row level security;
create policy phrases_read on query_phrases for select to app using (true);
grant select on query_phrases to app;

comment on table query_phrases is
  'Search phrasings per country. {trade} and {city} are substituted exactly as
   find_vendors.py did — there is deliberately no {state} token, because the
   city string already carries the region in whatever form that country uses.';

-- The US set, copied verbatim from 010_seed. Stated explicitly rather than
-- left implicit, so "what does the US actually search?" has one answer.
insert into query_phrases (country, trade_key, templates, note) values
  ('US', null, array[
    '{trade} in {city}',
    'residential {trade} near {city}',
    '{trade} contractor {city}',
    'emergency {trade} {city}',
    'local {trade} company {city}',
    'licensed {trade} {city}',
    '{trade} repair service {city}'
  ], 'Ported verbatim from find_vendors.py L172. Do not reword — these are the
      strings the Day 4 yield was measured against.'),

  -- "Contractor" and "licensed" are Americanisms. A British search says
  -- "local", "near me", and names the certification body.
  ('GB', null, array[
    '{trade} in {city}',
    'local {trade} {city}',
    '{trade} near {city}',
    'emergency {trade} {city}',
    '{trade} company {city}',
    'domestic {trade} {city}',
    '{trade} services {city}'
  ], 'No "contractor" (means a different trade in the UK) and no "licensed"
      (the UK talks about registration bodies, per trade).'),

  ('IE', null, array[
    '{trade} in {city}',
    'local {trade} {city}',
    '{trade} near {city}',
    'emergency {trade} {city}',
    '{trade} services {city}',
    'domestic {trade} {city}',
    '{trade} company {city}'
  ], 'Follows the UK set.'),

  -- Australian searches lean on "near me" and the suburb name, and
  -- "tradesman" is the generic term.
  ('AU', null, array[
    '{trade} {city}',
    '{trade} near {city}',
    'local {trade} {city}',
    'emergency {trade} {city}',
    '{trade} services {city}',
    'residential {trade} {city}',
    'licensed {trade} {city}'
  ], 'Licensing IS the Australian term — most trades are licensed per state.')
on conflict (country, coalesce(trade_key, '')) do nothing;

-- Trade-specific overrides, where the generic phrasing produces nonsense.
insert into query_phrases (country, trade_key, templates, note) values
  -- "emergency heating engineer" is right; "heating engineer repair service"
  -- is not a phrase anyone types.
  ('GB', 'hvac', array[
    'heating engineer {city}',
    'boiler repair {city}',
    'gas safe engineer {city}',
    'emergency heating engineer {city}',
    'boiler service {city}',
    'central heating {city}',
    'heating and plumbing {city}'
  ], 'Boiler work is the bulk of UK domestic heating; Gas Safe is the register.'),

  ('GB', 'window replacement', array[
    'double glazing {city}',
    'window fitter {city}',
    'glazier {city}',
    'emergency glazier {city}',
    'upvc windows {city}',
    'window repair {city}',
    'double glazing company {city}'
  ], null),

  ('AU', 'hvac', array[
    'air conditioning {city}',
    'air con installation {city}',
    'split system installation {city}',
    'air conditioning repair {city}',
    'refrigeration mechanic {city}',
    'ducted air conditioning {city}',
    'air conditioning service {city}'
  ], 'Split systems and ducted are the two Australian install types.')
on conflict (country, coalesce(trade_key, '')) do nothing;

/**
 * The phrases to use for one trade in one country.
 *
 * Resolution order, most specific first:
 *   1. a trade-specific set for that country
 *   2. that country's default set
 *   3. the US default set
 *   4. the templates stored on the trade row (what shipped in 010)
 *
 * Four fallbacks looks like a lot. It is the difference between a new country
 * working immediately in English and returning zero results with no error.
 */
create or replace function phrases_for(p_country char(2), p_trade_key text)
returns text[]
language sql stable as $$
  select coalesce(
    (select templates from query_phrases
      where country = p_country and trade_key = p_trade_key),
    (select templates from query_phrases
      where country = p_country and trade_key is null),
    (select templates from query_phrases
      where country = 'US' and trade_key is null),
    (select query_templates from trades
      where trade_key = p_trade_key and org_id is null limit 1)
  )
$$;

grant execute on function phrases_for(char(2), text) to app;

-- --------------------------------------------------- aliases into the search
/**
 * The words worth searching for one trade in one country.
 *
 * The localised label first, then the aliases seeded in 023. A UK plumber
 * search should try "plumber" AND "plumbing and heating"; a UK hvac search
 * should try "heating engineer" AND "gas safe engineer", because contractors
 * describe themselves as one or the other and Places matches on the words.
 *
 * Capped at three. Every extra term is another billed call per town, and the
 * pilot showed sharply diminishing returns past the second phrasing.
 */
create or replace function trade_terms(p_country char(2), p_trade_key text)
returns text[]
language sql stable as $$
  select (array[coalesce(l.label, p_trade_key)]
          || coalesce(l.aliases, '{}'))[1:3]
    from trade_locales l
   where l.trade_key = p_trade_key and l.country = p_country
   union all
  select array[p_trade_key]
   where not exists (select 1 from trade_locales l2
                      where l2.trade_key = p_trade_key and l2.country = p_country)
   limit 1
$$;

grant execute on function trade_terms(char(2), text) to app;

-- claim_next_town_trade already carries the country and the localised label.
-- Add the phrase set and the terms, so the worker composes queries without a
-- second round trip per town-trade.
drop function if exists claim_next_town_trade(uuid);

create function claim_next_town_trade(p_job uuid)
returns table (job_tt_id uuid, town_trade_id uuid, city text, state_code text,
               allowed_states text[], trade_label text, templates text[],
               templates_already int, country char(2), address_form text,
               terms text[])
language plpgsql as $$
declare v_row record;
begin
  if exists (select 1 from search_jobs j
              where j.id = p_job
                and (j.cancel_requested or j.queries_spent >= j.queries_granted)) then
    update job_town_trades set status = 'skipped', finished_at = now()
     where job_id = p_job and status = 'pending';
    return;
  end if;

  update job_town_trades jtt
     set status = 'searching', started_at = now()
   where jtt.id = (
     select x.id from job_town_trades x
       join town_trades tt on tt.id = x.town_trade_id
       join trades tr      on tr.id = tt.trade_id
      where x.job_id = p_job and x.status = 'pending'
      order by tt.priority desc, tr.sort_order, x.id
      for update of x skip locked
      limit 1)
  returning jtt.id, jtt.town_trade_id into v_row;

  if v_row.id is null then return; end if;

  update town_trades set status = 'searching' where id = v_row.town_trade_id;

  return query
  select v_row.id, v_row.town_trade_id, t.city, t.state_code, t.allowed_states,
         coalesce(tl.label, tr.trade_key, tr.label),
         phrases_for(t.country, tr.trade_key),
         tt.templates_used, t.country, co.address_form,
         trade_terms(t.country, tr.trade_key)
    from town_trades tt
    join towns  t  on t.id  = tt.town_id
    join trades tr on tr.id = tt.trade_id
    join countries co on co.code = t.country
    left join trade_locales tl
      on tl.trade_key = tr.trade_key and tl.country = t.country
   where tt.id = v_row.town_trade_id;
end $$;

revoke all on function claim_next_town_trade(uuid) from public, app;

-- ============================================================================
-- Data protection
--
-- NOT legal advice, and the UI says so. What this provides is the mechanism:
-- a retention period that is actually enforced, a recorded lawful basis, and
-- erasure that works. Someone at MiniMax still has to decide the policy.
-- ============================================================================

create table data_requests (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organisations(id) on delete cascade,
  kind        text not null check (kind in ('erasure','access','objection')),
  -- What was asked about. An email address, usually — the contractor writes
  -- in and asks to be removed.
  subject     text not null,
  requested_at timestamptz not null default now(),
  requested_by uuid references users(id),
  completed_at timestamptz,
  -- What we actually did, for the audit trail. A request you cannot prove you
  -- honoured is a request you did not honour.
  outcome     text,
  vendors_affected int
);

create index data_requests_org_idx on data_requests (org_id, requested_at desc);

alter table data_requests enable row level security;
create policy requests_rw on data_requests for all to app
  using (org_id = current_org_id()) with check (org_id = current_org_id());
grant select, insert, update on data_requests to app;

/**
 * Erase a contractor's personal data on request.
 *
 * Deletes the ADDRESSES, not the company. A business name, rating and
 * website are not personal data; "ben@fargoroof.example" is. Keeping the
 * vendor row with a tombstone means the same search will not re-collect them
 * next month, which is what an erasure request actually asks for.
 */
create or replace function erase_contact(p_org uuid, p_email text, p_user uuid)
returns integer
language plpgsql as $$
declare v_n int; v_req uuid;
begin
  insert into data_requests (org_id, kind, subject, requested_by)
  values (p_org, 'erasure', p_email, p_user)
  returning id into v_req;

  with hit as (
    select ve.vendor_id
      from vendor_emails ve join vendors v on v.id = ve.vendor_id
     where v.org_id = p_org and lower(ve.address::text) = lower(p_email)
  ), gone as (
    delete from vendor_emails ve
     using hit where ve.vendor_id = hit.vendor_id
    returning ve.vendor_id
  )
  select count(distinct vendor_id)::int into v_n from gone;

  -- The tombstone. Without it the next sweep finds them again and the
  -- erasure lasts until the following month.
  update vendors v
     set system_notes = v.system_notes || array['erasure requested — do not re-collect'],
         qualified = false,
         reject_reason = 'erasure requested'
   where v.org_id = p_org
     and exists (select 1 from data_requests d
                  where d.id = v_req and lower(p_email) like '%@' || split_part(v.domain::text, '@', 1))
     or (v.org_id = p_org and v.domain is not null
         and lower(p_email) like '%@' || lower(v.domain::text));

  update data_requests
     set completed_at = now(), vendors_affected = v_n,
         outcome = format('%s address(es) deleted; vendor tombstoned', v_n)
   where id = v_req;

  return v_n;
end $$;

/**
 * Delete addresses older than the retention period.
 *
 * Runs on the worker daily. The default is 730 days (two years), which is a
 * common B2B marketing retention period — but it IS a default, not a
 * recommendation, and the settings screen says so.
 *
 * Addresses attached to a contractor you have actually corresponded with are
 * kept: there is a live business relationship there, which is a different
 * lawful basis from the one that justified collecting it.
 */
create or replace function enforce_retention(p_org uuid)
returns integer
language plpgsql as $$
declare v_days int; v_n int;
begin
  v_days := setting_int(p_org, 'retention_days', 730);
  if v_days <= 0 then return 0; end if;   -- 0 disables, deliberately

  with gone as (
    delete from vendor_emails ve
     using vendors v
     where v.id = ve.vendor_id
       and v.org_id = p_org
       and ve.verified_at < now() - (v_days * interval '1 day')
       and not exists (
         select 1 from outreach o
          where o.vendor_id = v.id
            and o.status in ('emailed','replied','bid_received'))
    returning ve.id
  ) select count(*)::int into v_n from gone;

  return v_n;
end $$;

-- Defaults for every existing org. Conservative: two years, and a lawful
-- basis that has to be confirmed rather than assumed.
insert into settings (org_id, key, value)
select id, 'retention_days', '730'::jsonb from organisations
on conflict (org_id, key) do nothing;

insert into settings (org_id, key, value)
select id, 'lawful_basis', '"not set"'::jsonb from organisations
on conflict (org_id, key) do nothing;

-- ---------------------------------------------------------- api wrappers
create or replace function api_erase_contact(p_email text) returns integer
language sql security definer set search_path = public, pg_temp as $$
  select erase_contact(api_org(), p_email, app_user_id())
$$;

create or replace function api_enforce_retention() returns integer
language sql security definer set search_path = public, pg_temp as $$
  select enforce_retention(api_org())
$$;

/** What retention WOULD delete, without deleting it. */
create or replace function api_retention_preview()
returns table (retention_days int, would_delete int, oldest timestamptz,
               protected_by_outreach int)
language sql stable security definer set search_path = public, pg_temp as $$
  select setting_int(api_org(), 'retention_days', 730),
         (select count(*)::int from vendor_emails ve join vendors v on v.id = ve.vendor_id
           where v.org_id = api_org()
             and ve.verified_at < now()
               - (setting_int(api_org(),'retention_days',730) * interval '1 day')
             and not exists (select 1 from outreach o where o.vendor_id = v.id
                              and o.status in ('emailed','replied','bid_received'))),
         (select min(ve.verified_at) from vendor_emails ve join vendors v on v.id = ve.vendor_id
           where v.org_id = api_org()),
         (select count(*)::int from vendor_emails ve join vendors v on v.id = ve.vendor_id
           where v.org_id = api_org()
             and exists (select 1 from outreach o where o.vendor_id = v.id
                          and o.status in ('emailed','replied','bid_received')))
$$;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('api_erase_contact','api_enforce_retention',
                                'api_retention_preview')
  loop execute format('grant execute on function %s to app', r.sig); end loop;

  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('erase_contact','enforce_retention')
  loop execute format('revoke all on function %s from public, app', r.sig); end loop;
end $$;

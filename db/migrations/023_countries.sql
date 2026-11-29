-- ============================================================================
-- 023  Countries and trade localisation
--
-- The problem: `trades.label` is currently BOTH the identifier and the display
-- name AND the word substituted into the Google query. Three jobs, one column.
-- Renaming "hvac" to "Air Conditioning" for Australia would therefore rename
-- it everywhere — including in article_matches(), which joins on it, and in
-- every query template.
--
-- So: split them. `trade_key` is the stable identifier and never changes.
-- `trade_locales` holds what each country CALLS it. The search phrase itself
-- is Task 3.3; this migration only makes the split possible without breaking
-- anything that exists today.
--
-- The US stays the default for every existing org, and every existing label
-- becomes its own key, so nothing observable changes until someone picks a
-- different country.
-- ============================================================================

create table countries (
  code            char(2) primary key,      -- ISO 3166-1 alpha-2
  name            text not null,
  -- What the UI should CALL a postcode. "ZIP code" is meaningless outside the
  -- US and "Postcode" reads as a typo to an American.
  postcode_label  text not null,
  postcode_example text not null,
  -- The administrative level above a town: state, county, province…
  region_label    text not null,
  currency        char(3) not null,
  -- A HINT ONLY. The API computes readiness live from zip_codes, because a
  -- stored flag is stale the moment a table is truncated or a backup restored,
  -- and "ready" that is not actually ready is the failure this prevents.
  geonames_ready  boolean not null default false,
  -- Whether Places search expects "Town, REGION" or just "Town".
  address_form    text not null default '{town}, {region}',
  active          boolean not null default true,
  sort_order      integer not null default 100
);

comment on table countries is
  'Reference data, not tenant data — every org sees the same list and picks
   one. RLS therefore allows a plain read to everybody.';

insert into countries
  (code, name, postcode_label, postcode_example, region_label, currency,
   geonames_ready, address_form, active, sort_order) values
  ('US','United States','ZIP code','58102','State','USD', true,
   '{town}, {region}', true, 1),
  ('AU','Australia','Postcode','2000','State','AUD', false,
   '{town} {region}', true, 2),
  ('GB','United Kingdom','Postcode','SW1A 1AA','County','GBP', false,
   '{town}, {region}', true, 3),
  ('IE','Ireland','Eircode','D02 X285','County','EUR', false,
   '{town}, {region}', false, 4),
  ('DE','Germany','Postleitzahl','10115','State','EUR', false,
   '{town}', false, 5),
  ('FR','France','Code postal','75001','Region','EUR', false,
   '{town}', false, 6),
  ('ES','Spain','Código postal','28001','Province','EUR', false,
   '{town}', false, 7),
  ('NL','Netherlands','Postcode','1011 AB','Province','EUR', false,
   '{town}', false, 8)
on conflict (code) do nothing;

alter table countries enable row level security;
create policy countries_read on countries for select to app using (true);
grant select on countries to app;

-- ------------------------------------------------------------- trade_key
-- The identifier, split out from the display name.
alter table trades add column trade_key text;

-- Every existing label becomes its own key. Nothing observable changes.
update trades set trade_key = label where trade_key is null;

alter table trades alter column trade_key set not null;
create index trades_key_idx on trades (trade_key);

-- NOTE: the trigger that defaults trade_key lives in 024, not here.
-- This migration had already run in production by the time the gap was found,
-- and a migration that has run is never re-run — so the fix has to be in a
-- LATER file or it silently does nothing on exactly the box that needs it.

comment on column trades.trade_key is
  'Stable identifier. NEVER localise or rename this — article_matches(),
   news_keywords and every query template key off it. `label` is the display
   name and may differ per country via trade_locales.';

-- ---------------------------------------------------------- trade_locales
create table trade_locales (
  trade_key text not null,
  country   char(2) not null references countries(code) on delete cascade,
  label     text not null,
  -- Alternative words worth searching alongside the label, for countries
  -- where one trade goes by several names. Used by Task 3.3.
  aliases   text[] not null default '{}',
  primary key (trade_key, country)
);

alter table trade_locales enable row level security;
create policy locales_read on trade_locales for select to app using (true);
grant select on trade_locales to app;

-- US is the baseline: label == key for all twenty.
insert into trade_locales (trade_key, country, label)
select trade_key, 'US', trade_key from trades where org_id is null
on conflict do nothing;

-- The ones that genuinely differ. A trade with no row for a country falls
-- back to the US label rather than showing a blank — see localised_trades().
insert into trade_locales (trade_key, country, label, aliases) values
  -- Australia
  ('hvac',                'AU', 'air conditioning', '{"air con","HVAC","refrigeration mechanic"}'),
  ('handyman',            'AU', 'handyman',         '{"odd job man"}'),
  ('landscaper',          'AU', 'landscaper',       '{"gardener"}'),
  ('house cleaning',      'AU', 'house cleaning',   '{"domestic cleaning"}'),
  ('flooring contractor', 'AU', 'flooring',         '{"floor sanding"}'),
  ('pest control',        'AU', 'pest control',     '{"termite inspection"}'),
  ('septic service',      'AU', 'septic service',   '{"septic tank pumping"}'),
  ('gutter installation', 'AU', 'guttering',        '{"gutter replacement"}'),
  ('window replacement',  'AU', 'window replacement', '{"glazier"}'),
  ('mold remediation',    'AU', 'mould remediation', '{"mould removal"}'),
  ('well water treatment','AU', 'water treatment',  '{"bore water treatment"}'),
  ('pool service',        'AU', 'pool service',     '{"pool maintenance"}'),

  -- United Kingdom
  ('hvac',                'GB', 'heating engineer', '{"boiler engineer","gas safe engineer"}'),
  ('plumber',             'GB', 'plumber',          '{"plumbing and heating"}'),
  ('electrician',         'GB', 'electrician',      '{"NICEIC electrician"}'),
  ('roofer',              'GB', 'roofer',           '{"roofing contractor"}'),
  ('handyman',            'GB', 'handyman',         '{"odd job man"}'),
  ('landscaper',          'GB', 'landscaper',       '{"gardener","garden maintenance"}'),
  ('painter',             'GB', 'painter and decorator', '{"decorator"}'),
  ('flooring contractor', 'GB', 'flooring fitter',  '{"carpet fitter"}'),
  ('pest control',        'GB', 'pest control',     '{}'),
  ('appliance repair',    'GB', 'appliance repair', '{"white goods repair"}'),
  ('garage door repair',  'GB', 'garage door repair', '{}'),
  ('septic service',      'GB', 'septic tank service', '{"cesspit emptying"}'),
  ('well water treatment','GB', 'water treatment',  '{"water softener"}'),
  ('tree service',        'GB', 'tree surgeon',     '{"arborist"}'),
  ('gutter installation', 'GB', 'guttering',        '{"gutter repair"}'),
  ('window replacement',  'GB', 'double glazing',   '{"glazier","window fitter"}'),
  ('foundation repair',   'GB', 'underpinning',     '{"subsidence repair"}'),
  ('mold remediation',    'GB', 'damp proofing',    '{"mould removal","damp specialist"}'),
  ('house cleaning',      'GB', 'cleaner',          '{"domestic cleaning"}'),
  ('pool service',        'GB', 'pool maintenance', '{}'),

  -- Ireland follows the UK closely, with the notable exception of the trade
  -- name for a heating engineer.
  ('hvac',                'IE', 'heating engineer', '{"RGI installer"}'),
  ('painter',             'IE', 'painter and decorator', '{}'),
  ('tree service',        'IE', 'tree surgeon',     '{"arborist"}'),
  ('window replacement',  'IE', 'double glazing',   '{}'),
  ('house cleaning',      'IE', 'cleaner',          '{}')
on conflict (trade_key, country) do nothing;

-- ------------------------------------------------------- the org's country
-- Stored in `settings` like every other org preference, so it needs no new
-- table and inherits the existing RLS.
insert into settings (org_id, key, value)
select id, 'country', '"US"'::jsonb from organisations
on conflict (org_id, key) do nothing;

create or replace function org_country(p_org uuid) returns char(2)
language sql stable as $$
  select coalesce(
    (select value #>> '{}' from settings where org_id = p_org and key = 'country'),
    'US')::char(2)
$$;

/**
 * Trades as the org's country names them.
 *
 * COALESCE down to the US label rather than showing nothing: a country with a
 * partial dictionary should still list all twenty trades, in English, rather
 * than silently hiding the ones nobody has translated yet.
 */
create or replace function localised_trades(p_org uuid)
returns table (id uuid, trade_key text, label text, aliases text[],
               active boolean, sort_order int, query_templates text[])
language sql stable as $$
  select t.id,
         t.trade_key,
         coalesce(l.label, us.label, t.trade_key) as label,
         coalesce(l.aliases, '{}')                as aliases,
         t.active, t.sort_order, t.query_templates
    from trades t
    left join trade_locales l
      on l.trade_key = t.trade_key and l.country = org_country(p_org)
    left join trade_locales us
      on us.trade_key = t.trade_key and us.country = 'US'
   where t.org_id is null or t.org_id = p_org
   order by t.sort_order, coalesce(l.label, us.label, t.trade_key)
$$;

-- ------------------------------------------------------------- api wrappers
create or replace function api_localised_trades()
returns table (id uuid, trade_key text, label text, aliases text[],
               active boolean, sort_order int, query_templates text[])
language sql stable security definer set search_path = public, pg_temp as $$
  select * from localised_trades(api_org())
$$;

create or replace function api_set_country(p_code char(2)) returns char(2)
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid := api_org();
begin
  if not exists (select 1 from countries where code = upper(p_code) and active) then
    raise exception 'unknown or inactive country %', p_code using errcode = '22023';
  end if;

  insert into settings (org_id, key, value)
  values (v_org, 'country', to_jsonb(upper(p_code)))
  on conflict (org_id, key) do update set value = excluded.value;

  return upper(p_code);
end $$;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('api_localised_trades','api_set_country','org_country')
  loop execute format('grant execute on function %s to app', r.sig); end loop;

  -- localised_trades() IS granted to app, unlike most p_org functions.
  -- article_matches() is SECURITY INVOKER and calls it, so revoking it here
  -- made the entire news endpoint 500 with "permission denied for function".
  --
  -- Safe to grant: it reads `trades`, `trade_locales` and one settings key,
  -- all of which app can already select. The most a caller could learn by
  -- passing someone else's org id is which country they operate in.
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public' and p.proname = 'localised_trades'
  loop execute format('grant execute on function %s to app', r.sig); end loop;
end $$;

-- ------------------------------------------------- keep the insight box right
-- article_matches() joined on trades.label. Once a label is localised that
-- join silently returns nothing — a UK org would see no insight at all, with
-- no error. Re-point it at trade_key, and key the keyword table the same way.
alter table news_keywords rename column trade_label to trade_key;

create or replace function article_matches(p_org uuid, p_article uuid)
returns table (trade_label text, contractors int, contactable int, keyword text)
language sql stable as $$
  with a as (
    select coalesce(title,'') || ' ' || coalesce(summary,'') as haystack
      from news_articles where id = p_article
  ), hits as (
    select distinct on (k.trade_key) k.trade_key, k.keyword
      from news_keywords k, a
     where k.trade_key is not null
       and a.haystack ilike '%' || k.keyword || '%'
     order by k.trade_key, length(k.keyword) desc
  )
  -- The LABEL that comes back is localised, so a UK reader is told
  -- "heating engineer", not "hvac" — while the matching stays on the key.
  select coalesce(lt.label, h.trade_key),
         (select count(*)::int from vendors v
            join trades tr on tr.id = v.trade_id
           where v.org_id = p_org and v.qualified and tr.trade_key = h.trade_key),
         (select count(distinct ve.vendor_id)::int
            from vendor_emails ve
            join vendors v on v.id = ve.vendor_id
            join trades tr on tr.id = v.trade_id
           where v.org_id = p_org and v.qualified and ve.mx_valid
             and tr.trade_key = h.trade_key),
         h.keyword
    from hits h
    left join lateral (
      select label from localised_trades(p_org) lt where lt.trade_key = h.trade_key
      limit 1) lt on true
   where exists (select 1 from vendors v join trades tr on tr.id = v.trade_id
                  where v.org_id = p_org and v.qualified and tr.trade_key = h.trade_key)
   order by 2 desc
$$;

create or replace function article_topics(p_article uuid)
returns text[]
language sql stable as $$
  select coalesce(array_agg(distinct k.keyword order by k.keyword), '{}')
    from news_keywords k, news_articles a
   where a.id = p_article
     and k.trade_key is null
     and (coalesce(a.title,'') || ' ' || coalesce(a.summary,'')) ilike '%' || k.keyword || '%'
$$;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('article_matches','article_topics')
  loop execute format('grant execute on function %s to app', r.sig); end loop;
end $$;

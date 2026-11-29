-- ============================================================================
-- 026  More countries, and one estimator for the unified New Search page
--
-- THE COUNTRY LIST. Only three were selectable because I gated `active` on
-- whether GeoNames data was loaded. That was the wrong lever: readiness is
-- now computed live from zip_codes, and the UI already warns when a country
-- has none. So every country GeoNames publishes postal data for is now
-- selectable, and the honest "not loaded yet" warning does the work that
-- hiding them was doing badly.
--
-- THE FREE TIER. `monthly_query_budget` was doing two jobs: how much we are
-- willing to spend, AND where Google stops being free. Raising it past 1,000
-- to get more emails silently started costing money with nothing on screen
-- saying so. Split into two settings so the UI can warn on the difference.
-- ============================================================================

-- ------------------------------------------------------------- countries
insert into countries
  (code, name, postcode_label, postcode_example, region_label, currency,
   address_form, active, sort_order) values
  ('NZ','New Zealand','Postcode','6011','Region','NZD','{town} {region}', true, 4),
  ('CA','Canada','Postal code','K1A 0B1','Province','CAD','{town}, {region}', true, 5),
  ('IT','Italy','CAP','00184','Region','EUR','{town}', true, 12),
  ('PT','Portugal','Código postal','1000-001','District','EUR','{town}', true, 13),
  ('BE','Belgium','Postcode','1000','Province','EUR','{town}', true, 14),
  ('AT','Austria','Postleitzahl','1010','State','EUR','{town}', true, 15),
  ('CH','Switzerland','Postleitzahl','8001','Canton','CHF','{town}', true, 16),
  ('SE','Sweden','Postnummer','111 20','County','SEK','{town}', true, 17),
  ('DK','Denmark','Postnummer','1050','Region','DKK','{town}', true, 18),
  ('NO','Norway','Postnummer','0150','County','NOK','{town}', true, 19),
  ('FI','Finland','Postinumero','00100','Region','EUR','{town}', true, 20),
  ('PL','Poland','Kod pocztowy','00-001','Voivodeship','PLN','{town}', true, 21)
on conflict (code) do nothing;

-- Everything seeded in 023 as inactive becomes selectable. The picker warns
-- when postcode data is missing; hiding the country instead just made it look
-- like we did not support it.
update countries set active = true
 where code in ('IE','DE','FR','ES','NL');

update countries set sort_order = 6  where code = 'IE';
update countries set sort_order = 10 where code = 'DE';
update countries set sort_order = 11 where code = 'FR';
update countries set sort_order = 12 where code = 'ES';
update countries set sort_order = 13 where code = 'NL';

-- Postcode shapes for the new ones. The `else` branch in looks_like_postcode
-- accepts 4-6 digits, which is right for most of Europe but wrong for Canada
-- and the Netherlands.
create or replace function looks_like_postcode(p_country char(2), p_input text)
returns boolean
language sql immutable as $$
  select case upper(p_country)
    when 'US' then p_input ~ '^\s*[0-9]{5}(-[0-9]{4})?\s*$'
    when 'AU' then p_input ~ '^\s*[0-9]{4}\s*$'
    when 'NZ' then p_input ~ '^\s*[0-9]{4}\s*$'
    -- UK: also accepts an outward code alone ("SW1A"), which is what people
    -- usually mean when they say "cover this area".
    when 'GB' then p_input ~* '^\s*[A-Z]{1,2}[0-9][A-Z0-9]?(\s*[0-9][A-Z]{2})?\s*$'
    when 'IE' then p_input ~* '^\s*[A-Z][0-9]{2}\s*[A-Z0-9]{4}\s*$'
    -- Canada alternates letter/digit and GeoNames only carries the first
    -- three characters (the "forward sortation area"), so accept both.
    when 'CA' then p_input ~* '^\s*[A-Z][0-9][A-Z](\s*[0-9][A-Z][0-9])?\s*$'
    when 'NL' then p_input ~* '^\s*[0-9]{4}\s*[A-Z]{2}\s*$'
    when 'PT' then p_input ~ '^\s*[0-9]{4}(-[0-9]{3})?\s*$'
    when 'PL' then p_input ~ '^\s*[0-9]{2}-?[0-9]{3}\s*$'
    when 'SE' then p_input ~ '^\s*[0-9]{3}\s?[0-9]{2}\s*$'
    when 'CH' then p_input ~ '^\s*[0-9]{4}\s*$'
    when 'AT' then p_input ~ '^\s*[0-9]{4}\s*$'
    when 'BE' then p_input ~ '^\s*[0-9]{4}\s*$'
    when 'DK' then p_input ~ '^\s*[0-9]{4}\s*$'
    when 'NO' then p_input ~ '^\s*[0-9]{4}\s*$'
    when 'FI' then p_input ~ '^\s*[0-9]{5}\s*$'
    when 'DE' then p_input ~ '^\s*[0-9]{5}\s*$'
    when 'FR' then p_input ~ '^\s*[0-9]{5}\s*$'
    when 'ES' then p_input ~ '^\s*[0-9]{5}\s*$'
    when 'IT' then p_input ~ '^\s*[0-9]{5}\s*$'
    else p_input ~ '^\s*[0-9]{3,6}\s*$'
  end
$$;

grant execute on function looks_like_postcode(char(2), text) to app;

-- English phrasings for the rest of Europe. Not translations — Places matches
-- what contractors write on their own listings, and in most of these markets
-- that is the local language. This is a starting point that works, with a
-- comment saying it is not the finished job.
insert into query_phrases (country, trade_key, templates, note)
select c.code, null, array[
  '{trade} {city}',
  '{trade} in {city}',
  'local {trade} {city}',
  'emergency {trade} {city}',
  '{trade} services {city}',
  '{trade} company {city}',
  '{trade} near {city}'
], 'PLACEHOLDER — English phrasings. Works, but a native-language set would
    find more: contractors write their own listings in the local language.'
  from countries c
 where c.code in ('NZ','CA','DE','FR','ES','NL','IT','PT','BE','AT','CH',
                  'SE','DK','NO','FI','PL')
on conflict (country, coalesce(trade_key, '')) do nothing;

-- New Zealand and Canada speak English, so they get a real set rather than
-- the placeholder.
update query_phrases set templates = array[
  '{trade} {city}',
  '{trade} near {city}',
  'local {trade} {city}',
  'emergency {trade} {city}',
  '{trade} services {city}',
  'residential {trade} {city}',
  'licensed {trade} {city}'
], note = 'Follows the Australian set — same idiom.'
 where country = 'NZ' and trade_key is null;

update query_phrases set templates = array[
  '{trade} in {city}',
  'residential {trade} near {city}',
  '{trade} contractor {city}',
  'emergency {trade} {city}',
  'local {trade} company {city}',
  'licensed {trade} {city}',
  '{trade} services {city}'
], note = 'Follows the US set — same idiom, except "licensed" varies by province.'
 where country = 'CA' and trade_key is null;

-- ---------------------------------------------------------- the free tier
-- Two different numbers that were one setting:
--   free_tier_queries    where Google stops being free (their number, 1,000)
--   monthly_query_budget what we are willing to spend  (ours)
--
-- Raising the budget past the free tier is allowed and always was — it is one
-- number in Settings. What was missing is anything telling you that queries
-- past the first thousand are billed at roughly $0.035 each.
insert into settings (org_id, key, value)
select id, 'free_tier_queries', '1000'::jsonb from organisations
on conflict (org_id, key) do nothing;

insert into settings (org_id, key, value)
select id, 'cost_per_query_usd', '0.035'::jsonb from organisations
on conflict (org_id, key) do nothing;

-- ============================================================================
-- One estimator for the whole New Search page
--
-- The old /api/jobs/estimate could only price town IDs that already existed,
-- because coverage and search were separate pages. Now that they are one
-- page, "what would searching Houston cost?" has to be answerable BEFORE
-- Houston exists in the towns table.
--
-- Nothing here writes. It resolves the location, counts what a radius would
-- pick up, and adds that to whatever is already pending.
-- ============================================================================
-- ============================================================================
-- One selection predicate, two kinds of identifier.
--
-- The New Search form keys trades on trade_key, because the display label is
-- localised and a selection keyed on a label empties itself the moment someone
-- switches country. Everything older — /api/jobs/sweep, the job detail view,
-- every existing test — passes trade ids.
--
-- Rather than force one caller to translate (and get it wrong in exactly one
-- code path), the filter accepts either. An empty or absent selection means
-- everything, which is the convention the sweep already used.
-- ============================================================================
create or replace function trade_selected(p_key text, p_id uuid, p_sel text[])
returns boolean language sql immutable as $$
  select p_sel is null
      or cardinality(p_sel) = 0
      or p_key = any (p_sel)
      or p_id::text = any (p_sel);
$$;

create or replace function estimate_search(
  p_org uuid,
  p_templates int default null,
  p_max_pages int default null,
  p_trades text[] default null,        -- trade_key OR id, see trade_selected
  p_states text[] default null,
  p_towns uuid[] default null,
  p_location text default null,
  p_radius double precision default null
) returns table (
  resolved_city text,
  resolved_region text,
  location_ok boolean,
  new_towns int,
  existing_town_trades int,
  new_town_trades int,
  total_town_trades int,
  per_town_trade int,
  queries int
)
language plpgsql stable as $$
declare
  v_country char(2) := org_country(p_org);
  v_tpl int; v_pages int; v_per int;
  v_radius double precision;
  v_lat double precision; v_lng double precision;
  v_city text; v_region text;
  v_trade_count int;
  v_new_towns int := 0;
  v_existing int;
begin
  v_tpl    := coalesce(p_templates, setting_int(p_org, 'templates_per_pass', 2));
  v_pages  := greatest(1, least(3, coalesce(p_max_pages,
                setting_int(p_org, 'max_pages', 1))));
  v_per    := v_tpl * v_pages;
  v_radius := coalesce(p_radius, setting_int(p_org, 'service_radius_miles', 25));

  -- How many trades this search covers. Empty selection means all of them,
  -- which is the same convention the sweep uses.
  select count(*)::int into v_trade_count
    from trades t
   where t.active and (t.org_id is null or t.org_id = p_org)
     and trade_selected(t.trade_key, t.id, p_trades);

  -- What is already queued and matches the selection.
  select count(*)::int into v_existing
    from town_trades tt
    join towns tn on tn.id = tt.town_id
    join trades tr on tr.id = tt.trade_id
   where tt.org_id = p_org
     and tt.status in ('pending','deferred')
     and tn.country = v_country
     and trade_selected(tr.trade_key, tr.id, p_trades)
     and (p_towns is null or cardinality(p_towns) = 0
          or tn.id = any (p_towns))
     and (p_states is null or cardinality(p_states) = 0
          or tn.state_code = any (p_states));

  -- A location narrows rather than adds to the pending count, so when one is
  -- given we price ONLY that place.
  if p_location is not null and btrim(p_location) <> '' then
    select r.city, r.state_code, r.lat, r.lng
      into v_city, v_region, v_lat, v_lng
      from resolve_place(v_country, p_location) r limit 1;

    if v_lat is null then
      return query select null::text, null::text, false, 0, 0, 0, 0, v_per, 0;
      return;
    end if;

    -- Towns inside the ring that we do not already hold.
    select count(*)::int into v_new_towns
      from (
        select distinct z.city, z.state_code
          from zips_within_radius(v_country, v_lat, v_lng, v_radius) z
      ) ring
     where not exists (
       select 1 from towns t
        where t.org_id = p_org and t.country = v_country
          and t.city = ring.city and t.state_code = ring.state_code);

    -- Pending town-trades we already hold inside that ring.
    select count(*)::int into v_existing
      from town_trades tt
      join towns tn on tn.id = tt.town_id
      join trades tr on tr.id = tt.trade_id
     where tt.org_id = p_org
       and tt.status in ('pending','deferred')
       and tn.country = v_country
       and trade_selected(tr.trade_key, tr.id, p_trades)
       and exists (
         select 1 from zips_within_radius(v_country, v_lat, v_lng, v_radius) z
          where z.city = tn.city and z.state_code = tn.state_code);
  end if;

  return query select
    v_city,
    v_region,
    (p_location is null or btrim(p_location) = '' or v_lat is not null),
    v_new_towns,
    v_existing,
    v_new_towns * v_trade_count,
    v_existing + (v_new_towns * v_trade_count),
    v_per,
    (v_existing + (v_new_towns * v_trade_count)) * v_per;
end $$;

create or replace function api_estimate_search(
  p_templates int default null, p_max_pages int default null,
  p_trades text[] default null, p_states text[] default null,
  p_towns uuid[] default null,
  p_location text default null, p_radius double precision default null
) returns table (
  resolved_city text, resolved_region text, location_ok boolean,
  new_towns int, existing_town_trades int, new_town_trades int,
  total_town_trades int, per_town_trade int, queries int
)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from estimate_search(api_org(), p_templates, p_max_pages,
                                p_trades, p_states, p_towns, p_location, p_radius)
$$;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public' and p.proname = 'api_estimate_search'
  loop execute format('grant execute on function %s to app', r.sig); end loop;

  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public' and p.proname = 'estimate_search'
  loop execute format('revoke all on function %s from public, app', r.sig); end loop;
end $$;

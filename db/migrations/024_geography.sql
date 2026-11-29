-- ============================================================================
-- 024  Global geography
--
-- `zip_codes.zip` is `char(5) primary key`. Three things wrong with that once
-- more than one country exists:
--
--   1. US 58102 and a French 58102 would collide on the primary key. One of
--      them would silently lose.
--   2. char(5) cannot hold "SW1A 1AA" or "D02 X285". It would not error — it
--      would TRUNCATE, and "SW1A " resolves to nothing.
--   3. `state_code char(2)` fits US states and Australian ones, but a UK
--      county ("Greater London") and an Irish one ("Co. Dublin") do not.
--
-- So the key becomes (country, code), the code widens, and the region widens.
-- Every existing row is US and stays exactly where it is.
--
-- The table keeps the name `zip_codes` deliberately. Renaming it to
-- `postcodes` would touch zips_within_radius(), the loader, six functions and
-- every test — a lot of churn for a nicer noun, on a day when the actual
-- change is the primary key.
-- ============================================================================

-- ---------------------------------------------------- trade_key backfill
/**
 * Default trade_key to the label.
 *
 * 023 made trades.trade_key NOT NULL. Anything that inserts a trade without
 * one — an org-specific override from the API, a fixture, a hand-written
 * INSERT — fails a constraint it never knew about. The deploy caught this
 * because the test suite runs before the restart; it is here rather than in
 * 023 because 023 had already been applied, and an applied migration is never
 * re-run.
 */
create or replace function trades_default_key() returns trigger
language plpgsql as $$
begin
  if new.trade_key is null or new.trade_key = '' then
    new.trade_key := new.label;
  end if;
  return new;
end $$;

drop trigger if exists trades_key_default on trades;
create trigger trades_key_default
  before insert or update on trades
  for each row execute function trades_default_key();

-- Anything that slipped in between 023 and this migration.
update trades set trade_key = label where trade_key is null or trade_key = '';

-- ---------------------------------------------------------- dependent views
-- Postgres refuses ALTER COLUMN TYPE on anything a view selects, and
-- vendors_all is `select v.*`. Drop them here, recreate them at the bottom of
-- this file unchanged. Listed in dependency order — deduped depends on
-- ranked, ranked on all.
drop view if exists vendors_deduped;
drop view if exists vendors_ranked;
drop view if exists vendors_all;
drop view if exists threshold_preview;
drop view if exists coverage_by_state;
drop view if exists job_detail;
drop view if exists state_catalog;
-- search_summary aggregates towns.state_code; measured_yield and
-- monthly_progress read vendors. Postgres blocks the ALTER for any of them.
drop view if exists search_summary;

-- ------------------------------------------------------------ widen first
-- Order matters: widen the columns BEFORE touching the key, or the new
-- primary key would be built on a char(5) that cannot hold what we are about
-- to load into it.
alter table zip_codes
  add column country char(2) not null default 'US'
    references countries(code),
  -- text, not varchar(n): postcode formats vary more than any length we would
  -- pick, and Postgres stores them identically anyway.
  alter column zip type text,
  alter column state_code type text,
  -- GeoNames gives a region NAME for some countries and a CODE for others.
  add column region_name text;

alter table zip_codes drop constraint zip_codes_pkey;
alter table zip_codes add primary key (country, zip);

-- The lookup path for resolve_place(): country + normalised code.
create index zip_codes_lookup_idx on zip_codes (country, upper(replace(zip, ' ', '')));
create index zip_codes_city_idx   on zip_codes (country, lower(city), state_code);
-- The bounding box scan in zips_within_radius() is now per country.
create index zip_codes_geo_idx    on zip_codes (country, lat, lng);

comment on column zip_codes.zip is
  'Postal code AS PUBLISHED, including spaces — "SW1A 1AA", not "SW1A1AA".
   Compare through normalise_postcode(), never directly: users type it both
   ways and GeoNames is inconsistent about the space in UK outward codes.';

-- ---------------------------------------------------------------- towns
alter table towns
  add column country char(2) not null default 'US' references countries(code);

-- The uniqueness constraint has the same collision problem: "Springfield, IL"
-- in the US and a Springfield elsewhere.
-- Dropped by lookup, not by name: 002 declared it inline as
-- `unique (org_id, city, state_code)`, so Postgres generated the name and
-- guessing it wrong fails the whole migration.
do $$
declare v_name text;
begin
  select conname into v_name
    from pg_constraint
   where conrelid = 'towns'::regclass and contype = 'u'
     and array_length(conkey, 1) = 3;
  if v_name is not null then
    execute format('alter table towns drop constraint %I', v_name);
  end if;
end $$;

alter table towns add constraint towns_org_place_uniq
  unique (org_id, country, city, state_code);

create index towns_country_idx on towns (org_id, country, priority desc);

-- --------------------------------------------------------- normalisation
/**
 * One canonical form for comparing postcodes.
 *
 * "sw1a 1aa", "SW1A1AA" and "SW1A 1AA" are the same place. GeoNames is not
 * consistent about the space either, so normalising on BOTH sides is the only
 * thing that reliably matches.
 */
create or replace function normalise_postcode(p_code text)
returns text
language sql immutable as $$
  select upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'))
$$;

/**
 * Does this look like a postcode in this country, as opposed to a place name?
 *
 * Used to decide which branch resolve_place() takes. Deliberately loose: a
 * false positive costs one failed lookup, a false negative sends "58102" down
 * the city-name path where it can never match.
 */
create or replace function looks_like_postcode(p_country char(2), p_input text)
returns boolean
language sql immutable as $$
  select case upper(p_country)
    when 'US' then p_input ~ '^\s*[0-9]{5}(-[0-9]{4})?\s*$'
    when 'AU' then p_input ~ '^\s*[0-9]{4}\s*$'
    -- UK: one or two letters, digits, optional letter, space, digit, two
    -- letters. Also accepts an outward code alone ("SW1A"), which is what
    -- people usually mean when they say "cover this area".
    when 'GB' then p_input ~* '^\s*[A-Z]{1,2}[0-9][A-Z0-9]?(\s*[0-9][A-Z]{2})?\s*$'
    when 'IE' then p_input ~* '^\s*[A-Z][0-9]{2}\s*[A-Z0-9]{4}\s*$'
    when 'DE' then p_input ~ '^\s*[0-9]{5}\s*$'
    when 'FR' then p_input ~ '^\s*[0-9]{5}\s*$'
    when 'ES' then p_input ~ '^\s*[0-9]{5}\s*$'
    when 'NL' then p_input ~* '^\s*[0-9]{4}\s*[A-Z]{2}\s*$'
    else p_input ~ '^\s*[0-9]{4,6}\s*$'
  end
$$;

-- ------------------------------------------------------- radius, per country
create or replace function zips_within_radius(
  p_country char(2), p_lat double precision, p_lng double precision,
  p_miles double precision
) returns setof zip_codes
language sql stable parallel safe as $$
  select z.* from zip_codes z
  where z.country = p_country
    and z.lat between p_lat - (p_miles / 69.0) and p_lat + (p_miles / 69.0)
    and z.lng between p_lng - (p_miles / (69.0 * cos(radians(p_lat))))
                 and p_lng + (p_miles / (69.0 * cos(radians(p_lat))))
    and miles_between(p_lat, p_lng, z.lat, z.lng) <= p_miles
$$;

-- The old 3-argument form still exists and still means the US, so nothing
-- that has not been updated yet breaks. Marked deprecated rather than
-- dropped: a silent signature change is how a working query starts returning
-- an empty set.
drop function if exists zips_within_radius(double precision, double precision, double precision);
create function zips_within_radius(
  p_lat double precision, p_lng double precision, p_miles double precision
) returns setof zip_codes
language sql stable parallel safe as $$
  select * from zips_within_radius('US'::char(2), p_lat, p_lng, p_miles)
$$;

comment on function zips_within_radius(double precision, double precision, double precision) is
  'DEPRECATED — assumes the US. Call the four-argument form with a country.';

-- --------------------------------------------------------- resolve_place
/**
 * Turn what someone typed into a place, in the account's country.
 *
 * Three branches, tried in order:
 *   1. a postcode in that country's format
 *   2. "Town, REGION"
 *   3. a bare town name, if it is unambiguous within the country
 *
 * Branch 3 is new. "Manchester" is a perfectly reasonable thing for a UK user
 * to type, and there is no second Manchester in the UK — but there are eight
 * in the US, so it only resolves where the answer is not ambiguous.
 */
create or replace function resolve_place(p_country char(2), p_input text)
returns table (city text, state_code text, lat double precision,
               lng double precision, country char(2))
language plpgsql stable as $$
declare
  v_in text := btrim(p_input);
  v_city text; v_region text; v_norm text;
begin
  if v_in = '' then return; end if;

  -- 1. postcode
  if looks_like_postcode(p_country, v_in) then
    v_norm := normalise_postcode(v_in);
    return query
      select z.city, z.state_code, avg(z.lat), avg(z.lng), p_country
        from zip_codes z
       where z.country = p_country
         -- Prefix match so a UK outward code ("SW1A") finds every unit inside
         -- it, while a full code matches exactly.
         and normalise_postcode(z.zip) like v_norm || '%'
       group by z.city, z.state_code
       order by count(*) desc
       limit 1;
    if found then return; end if;
    -- Fall through: a string that LOOKS like a postcode but matches nothing
    -- might still be a place name. "2000" will not be, but trying costs
    -- nothing and returning empty here would be a dead end.
  end if;

  -- 2. "Town, REGION"
  if v_in ~ ',' then
    v_region := btrim(split_part(v_in, ',', 2));
    v_city   := btrim(split_part(v_in, ',', 1));
    return query
      select z.city, z.state_code, avg(z.lat), avg(z.lng), p_country
        from zip_codes z
       where z.country = p_country
         and lower(z.city) = lower(v_city)
         and (upper(z.state_code) = upper(v_region)
              or lower(coalesce(z.region_name, '')) = lower(v_region))
       group by z.city, z.state_code
       limit 1;
    if found then return; end if;
  end if;

  -- 3. a bare town name, only where it is unambiguous in this country
  return query
    with hits as (
      select z.city, z.state_code, avg(z.lat) as lat, avg(z.lng) as lng
        from zip_codes z
       where z.country = p_country and lower(z.city) = lower(v_in)
       group by z.city, z.state_code
    )
    select h.city, h.state_code, h.lat, h.lng, p_country
      from hits h
     where (select count(*) from hits) = 1;
end $$;

-- Same deprecation shim as above: the old one-argument form means the US.
drop function if exists resolve_place(text);
create function resolve_place(p_input text)
returns table (city text, state_code char(2), lat double precision,
               lng double precision)
language sql stable as $$
  select r.city, r.state_code::char(2), r.lat, r.lng
    from resolve_place('US'::char(2), p_input) r
$$;

-- ------------------------------------------------- coverage, country-aware
create or replace function add_coverage(
  p_org uuid, p_input text,
  p_radius double precision default null, p_added_by uuid default null
) returns integer
language plpgsql as $$
declare
  v_lat double precision; v_lng double precision;
  v_added int; v_radius double precision; v_states text[];
  v_country char(2) := org_country(p_org);
begin
  select r.lat, r.lng into v_lat, v_lng
    from resolve_place(v_country, p_input) r limit 1;
  if v_lat is null then
    raise exception 'could not resolve % in %', p_input, v_country
      using errcode = '22023';
  end if;

  v_radius := coalesce(p_radius, setting_int(p_org, 'service_radius_miles', 25));

  -- Every region present in the ring. This single line is the border-market
  -- fix, and it works just as well for a town on the Welsh border as for
  -- Moorhead/Fargo.
  select array_agg(distinct z.state_code order by z.state_code)
    into v_states
    from zips_within_radius(v_country, v_lat, v_lng, v_radius) z;

  with grouped as (
    select z.city, z.state_code,
           avg(z.lat) as lat, avg(z.lng) as lng,
           count(*)::int as zip_count,
           nullif(sum(z.population), 0)::int as population
      from zips_within_radius(v_country, v_lat, v_lng, v_radius) z
     group by z.city, z.state_code
  ), ins as (
    insert into towns (org_id, country, city, state_code, allowed_states,
                       lat, lng, zip_count, population, priority, source, added_by)
    -- No ::char(2) here. The casts these lines used to carry were left over
    -- from the US-only schema and would truncate "Greater London" to "Gr" —
    -- silently, because char() truncates rather than erroring.
    select p_org, v_country, g.city, g.state_code,
           v_states, g.lat, g.lng,
           g.zip_count, g.population, town_priority(g.population, 0),
           'radius', p_added_by
      from grouped g
    on conflict (org_id, country, city, state_code) do update
       set allowed_states = (select array_agg(distinct s order by s)
                               from unnest(towns.allowed_states
                                           || excluded.allowed_states) s)
    returning (xmax = 0) as inserted
  ) select count(*) filter (where inserted)::int into v_added from ins;

  perform sync_town_trades(p_org);
  return v_added;
end $$;

create or replace function estimate_coverage(
  p_org uuid, p_input text, p_radius double precision default null
) returns table (
  new_towns integer, new_town_trades integer, queries integer,
  months_of_free_budget numeric, cost_if_rushed numeric
)
language plpgsql stable as $$
declare v_lat double precision; v_lng double precision;
        v_tpl int; v_budget int; v_trades int; v_radius double precision;
        v_country char(2) := org_country(p_org);
begin
  select r.lat, r.lng into v_lat, v_lng
    from resolve_place(v_country, p_input) r limit 1;
  if v_lat is null then return; end if;

  v_radius := coalesce(p_radius, setting_int(p_org, 'service_radius_miles', 25));
  v_tpl    := setting_int(p_org, 'templates_per_pass', 2);
  v_budget := setting_int(p_org, 'monthly_query_budget', 1000);

  select count(*)::int into v_trades from trades
   where active and (org_id is null or org_id = p_org);

  return query
  with ring as (
    select distinct z.city, z.state_code
      from zips_within_radius(v_country, v_lat, v_lng, v_radius) z
  ), fresh as (
    select r.* from ring r
     where not exists (select 1 from towns t
                        where t.org_id = p_org and t.country = v_country
                          and t.city = r.city and t.state_code = r.state_code)
  ), n as (select count(*)::int as c from fresh)
  select n.c, n.c * v_trades, n.c * v_trades * v_tpl,
         round((n.c * v_trades * v_tpl)::numeric / nullif(v_budget,0), 1),
         round((n.c * v_trades * v_tpl)::numeric * 0.035, 2)
    from n;
end $$;

-- Whole-state (or county, or province) coverage, in the account's country.
-- p_state is TEXT now: a UK county is not two characters.
create or replace function add_state_coverage(
  p_org uuid, p_state text, p_top_n int default null
) returns integer
language plpgsql as $$
declare v_added int; v_country char(2) := org_country(p_org);
begin
  with grouped as (
    select z.city, z.state_code, avg(z.lat) lat, avg(z.lng) lng,
           count(*)::int zip_count, nullif(sum(z.population),0)::int population
      from zip_codes z
     where z.country = v_country and upper(z.state_code) = upper(p_state)
     group by z.city, z.state_code
  ), ranked as (
    select g.*, town_priority(g.population, 0) as priority
      from grouped g
     order by town_priority(g.population, 0) desc
     limit coalesce(p_top_n, 10000)
  ), ins as (
    insert into towns (org_id, country, city, state_code, allowed_states,
                       lat, lng, zip_count, population, priority, source)
    select p_org, v_country, r.city, r.state_code,
           array[r.state_code], r.lat, r.lng,
           r.zip_count, r.population, r.priority, 'state'
      from ranked r
    on conflict (org_id, country, city, state_code) do nothing
    returning 1
  ) select count(*)::int into v_added from ins;

  perform sync_town_trades(p_org);
  return v_added;
end $$;

create or replace function estimate_state_coverage(
  p_org uuid, p_state text, p_top_n int default null
) returns table (new_towns int, new_town_trades int, queries int,
                 months_of_free_budget numeric, cost_if_rushed numeric)
language plpgsql stable as $$
declare v_tpl int; v_budget int; v_trades int; v_country char(2) := org_country(p_org);
begin
  v_tpl    := setting_int(p_org, 'templates_per_pass', 2);
  v_budget := setting_int(p_org, 'monthly_query_budget', 1000);
  select count(*)::int into v_trades from trades
   where active and (org_id is null or org_id = p_org);

  return query
  with grouped as (
    select z.city, z.state_code, nullif(sum(z.population),0)::int population
      from zip_codes z
     where z.country = v_country and upper(z.state_code) = upper(p_state)
     group by z.city, z.state_code
  ), ranked as (
    select g.* from grouped g
     order by town_priority(g.population, 0) desc
     limit coalesce(p_top_n, 10000)
  ), fresh as (
    select r.* from ranked r
     where not exists (select 1 from towns t
                        where t.org_id = p_org and t.country = v_country
                          and t.city = r.city and t.state_code = r.state_code)
  ), n as (select count(*)::int c from fresh)
  select n.c, n.c * v_trades, n.c * v_trades * v_tpl,
         round((n.c * v_trades * v_tpl)::numeric / nullif(v_budget,0), 1),
         round((n.c * v_trades * v_tpl)::numeric * 0.035, 2)
    from n;
end $$;

-- state_catalog is recreated at the bottom, with the other views.

-- ------------------------------------------------------------------ grants
do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('normalise_postcode','looks_like_postcode',
                                'resolve_place','zips_within_radius')
  loop execute format('grant execute on function %s to app', r.sig); end loop;

  -- Still owner-only, reached through the api_* wrappers from 015.
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('add_coverage','estimate_coverage',
                                'add_state_coverage','estimate_state_coverage')
  loop execute format('revoke all on function %s from public, app', r.sig); end loop;
end $$;

-- Which countries actually have data loaded. Flipped by the loader script,
-- not by hand — a country marked ready with no rows would let someone add
-- coverage that silently resolves nothing.
create or replace function refresh_geonames_ready() returns void
language sql as $$
  update countries c
     set geonames_ready = exists (select 1 from zip_codes z where z.country = c.code)
$$;

select refresh_geonames_ready();

-- ============================================================================
-- Widening the region chain
--
-- zip_codes.state_code widened above, but the columns downstream of it did
-- not: towns.state_code, towns.allowed_states, vendors.state and
-- users.state_codes are all char(2). That fits "ND" and "NSW" is already too
-- long; "Greater London" would be silently TRUNCATED to "Gr" — no error, just
-- a town that can never be matched again.
--
-- char(2) also pads: 'ND'::char(2) is fine, but comparing a padded char to an
-- unpadded text is a class of bug we do not need.
-- ============================================================================

alter table towns
  alter column state_code type text,
  alter column allowed_states type text[] using allowed_states::text[];

-- The state-scoping policies compare vendors.state against
-- current_state_scope(), so Postgres blocks the ALTER on both. Dropped and
-- recreated identically below — the SECURITY of these two policies is load
-- bearing (they are what stops a TX rep seeing VA contractors), so they are
-- restated in full rather than patched.
drop policy if exists vendors_scoped  on vendors;
drop policy if exists outreach_scoped on outreach;

-- CREATE OR REPLACE cannot change a return type, so the old char(2)[] version
-- has to go. It can only be dropped while nothing depends on it, which is why
-- the policies above come first and the ones below come after.
drop function if exists current_state_scope();

alter table vendors alter column state type text;
alter table users   alter column state_codes type text[] using state_codes::text[];

create or replace function current_state_scope() returns text[]
language sql stable security definer set search_path = public, pg_temp as $$
  select case when u.role = 'admin' or cardinality(u.state_codes) = 0
              then null else u.state_codes end
    from users u where u.id = app_user_id()
$$;
grant execute on function current_state_scope() to app;

create policy vendors_scoped on vendors for all to app
  using (org_id = current_org_id()
         and (current_state_scope() is null
              or state = any(current_state_scope())))
  with check (org_id = current_org_id());

create policy outreach_scoped on outreach for all to app
  using (org_id = current_org_id()
         and (current_state_scope() is null
              or exists (select 1 from vendors v
                          where v.id = outreach.vendor_id
                            and v.state = any(current_state_scope()))))
  with check (org_id = current_org_id());

-- claim_next_town_trade declares its return columns explicitly, so widening
-- the underlying table is not enough — the function still promises char(2)
-- and would truncate on the way out.
-- Same rule: the return columns changed, so replace is not enough.
drop function if exists claim_next_town_trade(uuid);

create function claim_next_town_trade(p_job uuid)
returns table (job_tt_id uuid, town_trade_id uuid, city text, state_code text,
               allowed_states text[], trade_label text, templates text[],
               templates_already int, country char(2), address_form text)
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

  -- The trade LABEL is localised for the town's country, and address_form
  -- tells the worker whether Places wants "Town, REGION" or just "Town".
  -- Both travel with the claim so the worker needs no second query.
  return query
  select v_row.id, v_row.town_trade_id, t.city, t.state_code, t.allowed_states,
         coalesce(tl.label, tr.trade_key, tr.label),
         tr.query_templates, tt.templates_used,
         t.country, co.address_form
    from town_trades tt
    join towns  t  on t.id  = tt.town_id
    join trades tr on tr.id = tt.trade_id
    join countries co on co.code = t.country
    left join trade_locales tl
      on tl.trade_key = tr.trade_key and tl.country = t.country
   where tt.id = v_row.town_trade_id;
end $$;

revoke all on function claim_next_town_trade(uuid) from public, app;

-- Anything that compared a padded char(2) needs no change, but say plainly
-- what these columns now hold.
comment on column towns.state_code is
  'Region within the country: a US/AU state code, a UK or Irish county name.
   TEXT, not char(2) — "Greater London" does not fit in two characters and
   char() would truncate it without complaint.';


-- ============================================================================
-- Recreating the views dropped at the top.
--
-- Identical to 014/017/018 except that state columns are now text. Repeated
-- in full rather than patched, because a view definition that only exists as
-- a diff across four migrations is unreadable by the time it matters.
-- ============================================================================

create view vendors_all with (security_invoker = on) as
select
  v.*,
  e.address    as best_email,
  e.source_url as best_email_source,
  e.rank_score as best_email_rank,
  e.mx_valid   as best_email_mx_valid,
  e.kind       as best_email_kind,
  e.confidence as best_email_confidence,
  o.status     as outreach_status,
  o.date_contacted, o.bid_amount, o.notes,
  t.city as town_city, t.state_code as town_state, t.country as town_country,
  tr.label as trade_label, tr.trade_key,
  row_number() over (
    partition by v.org_id, coalesce(v.domain::text, v.id::text)
    order by (e.address is not null) desc, e.mx_valid desc nulls last,
             e.rank_score desc nulls last, v.reviews desc nulls last,
             v.rating desc nulls last, v.created_at
  ) as domain_rank
from vendors v
left join lateral (
  select ve.address, ve.source_url, ve.rank_score, ve.mx_valid, ve.kind, ve.confidence
    from vendor_emails ve
   where ve.vendor_id = v.id and ve.mx_valid is not false
   order by ve.mx_valid desc nulls last, ve.rank_score desc, ve.address
   limit 1) e on true
left join outreach o on o.vendor_id = v.id
left join towns    t on t.id = v.town_id
left join trades  tr on tr.id = v.trade_id;

create view vendors_ranked with (security_invoker = on) as
  select * from vendors_all where qualified;

create view vendors_deduped with (security_invoker = on) as
  select * from vendors_ranked where domain_rank = 1;

create view threshold_preview with (security_invoker = on) as
select v.org_id,
       t.min_reviews,
       count(*) filter (where coalesce(v.reviews,0) >= t.min_reviews
                          and coalesce(v.rating,0)  >= s.min_rating)  as vendors_at_bar,
       count(*) filter (where coalesce(v.reviews,0) >= t.min_reviews
                          and coalesce(v.rating,0)  >= s.min_rating
                          and v.website is not null)                  as crawlable
  from vendors v
  cross join lateral (
    select setting_int(v.org_id, 'min_rating', 43)::numeric / 10 as min_rating) s
  cross join (values (0),(5),(10),(15),(20),(25),(30),(50)) as t(min_reviews)
 where v.reject_reason is distinct from 'lead-gen directory'
   and v.reject_reason is distinct from 'out of state'
 group by v.org_id, t.min_reviews;

create view coverage_by_state with (security_invoker = on) as
with queue as (
  select t.org_id, t.country, t.state_code,
         count(distinct t.id)                                     as towns,
         count(*)                                                 as town_trades,
         count(*) filter (where tt.status in ('done','deferred')) as searched,
         coalesce(sum(tt.queries_spent), 0)                       as queries_spent
    from towns t
    join town_trades tt on tt.town_id = t.id
   group by t.org_id, t.country, t.state_code
), found as (
  select v.org_id, t.country, t.state_code,
         count(distinct v.id) filter (where v.qualified)             as vendors,
         count(distinct v.id) filter (where e.vendor_id is not null) as companies_with_email,
         count(distinct e.id)                                        as addresses
    from vendors v
    join towns t on t.id = v.town_id
    left join vendor_emails e on e.vendor_id = v.id and e.mx_valid
   group by v.org_id, t.country, t.state_code
)
select q.org_id, q.country, q.state_code, q.towns, q.town_trades, q.searched,
       coalesce(f.vendors, 0)              as vendors,
       coalesce(f.companies_with_email, 0) as companies_with_email,
       coalesce(f.addresses, 0)            as addresses,
       q.queries_spent
  from queue q
  left join found f
    on f.org_id = q.org_id and f.country = q.country
   and f.state_code = q.state_code;

create view job_detail with (security_invoker = on) as
select x.job_id, x.id as job_town_trade_id, x.status, x.templates_run,
       x.queries_spent, x.places_returned, x.qualified, x.error, x.finished_at,
       t.id as town_id, t.city, t.state_code, t.country,
       tr.id as trade_id, tr.label as trade, tr.trade_key,
       (select count(*)::int from vendors v
         where v.town_id = t.id and v.trade_id = tr.id and v.qualified) as vendors_now
  from job_town_trades x
  join town_trades tt on tt.id = x.town_trade_id
  join towns  t  on t.id  = tt.town_id
  join trades tr on tr.id = tt.trade_id;

create view state_catalog with (security_invoker = on) as
select z.country,
       z.state_code,
       max(coalesce(z.region_name, z.state_code))        as region_name,
       count(distinct z.city)::int                       as towns_available,
       (select count(*)::int from towns t
         where t.state_code = z.state_code
           and t.country = z.country
           and t.org_id = current_org_id())              as towns_covered,
       sum(z.population)::bigint                         as population
  from zip_codes z
 where z.country = org_country(current_org_id())
 group by z.country, z.state_code;

grant select on vendors_all, vendors_ranked, vendors_deduped, threshold_preview,
                coverage_by_state, job_detail, state_catalog to app;

-- search_summary, recreated. Unchanged except that `states` now aggregates a
-- text region rather than a char(2), so a UK job reads "Greater London,
-- Surrey" instead of two truncated letters.
create view search_summary with (security_invoker = on) as
select j.id,
       j.org_id,
       j.status,
       j.created_at,
       j.finished_at,
       j.templates,
       j.queries_spent,
       u.full_name                                              as created_by_name,
       (select count(*)::int from job_town_trades x
         where x.job_id = j.id)                                 as town_trades,
       (select count(*)::int from job_town_trades x
         where x.job_id = j.id and x.status = 'done')            as completed,
       (select count(*)::int from vendors v
         where v.first_seen_job_id = j.id and v.qualified)       as vendors,
       (select count(distinct ve.vendor_id)::int
          from vendor_emails ve join vendors v on v.id = ve.vendor_id
         where v.first_seen_job_id = j.id and ve.mx_valid)       as contactable,
       (select string_agg(distinct t.state_code, ', ' order by t.state_code)
          from job_town_trades x
          join town_trades tt on tt.id = x.town_trade_id
          join towns t on t.id = tt.town_id
         where x.job_id = j.id)                                  as states
  from search_jobs j
  left join users u on u.id = j.created_by;

grant select on search_summary to app;


-- The api_* wrappers from 019 still declare char(2). Re-point them at the
-- text versions, or "Greater London" is truncated on the way IN as well.
drop function if exists api_add_state_coverage(char(2), int);
drop function if exists api_estimate_state_coverage(char(2), int);

create function api_add_state_coverage(p_state text, p_top_n int default null)
returns integer
language sql security definer set search_path = public, pg_temp as $$
  select add_state_coverage(api_org(), p_state, p_top_n)
$$;

create function api_estimate_state_coverage(p_state text, p_top_n int default null)
returns table (new_towns int, new_town_trades int, queries int,
               months_of_free_budget numeric, cost_if_rushed numeric)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from estimate_state_coverage(api_org(), p_state, p_top_n)
$$;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('api_add_state_coverage','api_estimate_state_coverage')
  loop execute format('grant execute on function %s to app', r.sig); end loop;
end $$;

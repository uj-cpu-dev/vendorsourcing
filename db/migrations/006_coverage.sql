-- ============================================================================
-- 006  Coverage — the "you type it, the system does the rest" layer
-- ============================================================================

-- Resolve free-form input to a canonical place. Accepts '98022', 'Enumclaw, WA'
-- or 'Enumclaw WA'. Returns zero rows when it cannot resolve, so the UI can
-- report exactly which pasted lines failed instead of dropping them silently.
create or replace function resolve_place(p_input text)
returns table (city text, state_code char(2), lat double precision, lng double precision)
language plpgsql stable as $$
declare v_in text := btrim(p_input); v_city text; v_state char(2);
begin
  if v_in ~ '^[0-9]{5}$' then
    return query select z.city, z.state_code, z.lat, z.lng
                   from zip_codes z where z.zip = v_in;
    return;
  end if;

  v_state := upper(substring(v_in from '([A-Za-z]{2})\s*$'))::char(2);
  v_city  := btrim(regexp_replace(v_in, ',?\s*[A-Za-z]{2}\s*$', ''));

  return query
    select z.city, z.state_code, avg(z.lat), avg(z.lng)
      from zip_codes z
     where lower(z.city) = lower(v_city) and z.state_code = v_state
     group by z.city, z.state_code;
end $$;

-- Preview before committing. Powers "this adds 13 towns = 0.5 months of your
-- free budget — confirm?", so nobody queues a state by accident.
create or replace function estimate_coverage(
  p_org uuid, p_input text, p_radius double precision default null
) returns table (
  new_towns integer, new_town_trades integer, queries integer,
  months_of_free_budget numeric, cost_if_rushed numeric
)
language plpgsql stable as $$
declare v_lat double precision; v_lng double precision;
        v_tpl int; v_budget int; v_trades int; v_radius double precision;
begin
  select r.lat, r.lng into v_lat, v_lng from resolve_place(p_input) r limit 1;
  if v_lat is null then return; end if;

  v_radius := coalesce(p_radius, setting_int(p_org, 'service_radius_miles', 25));
  v_tpl    := setting_int(p_org, 'templates_per_pass', 2);
  v_budget := setting_int(p_org, 'monthly_query_budget', 1000);

  select count(*)::int into v_trades from trades
   where active and (org_id is null or org_id = p_org);

  return query
  with ring as (
    select distinct z.city, z.state_code from zips_within_radius(v_lat, v_lng, v_radius) z
  ), fresh as (
    select r.* from ring r
     where not exists (select 1 from towns t
                        where t.org_id = p_org and t.city = r.city
                          and t.state_code = r.state_code)
  ), n as (select count(*)::int as c from fresh)
  select n.c,
         n.c * v_trades,
         n.c * v_trades * v_tpl,
         round((n.c * v_trades * v_tpl)::numeric / nullif(v_budget,0), 1),
         round((n.c * v_trades * v_tpl)::numeric * 0.035, 2)
    from n;
end $$;

-- Seed the queue for every active trade against every town that lacks rows.
-- Idempotent; never resets progress on rows already done.
create or replace function sync_town_trades(p_org uuid) returns integer
language plpgsql as $$
declare v int;
begin
  with ins as (
    insert into town_trades (org_id, town_id, trade_id, priority)
    select t.org_id, t.id, tr.id, t.priority
      from towns t
      cross join trades tr
     where t.org_id = p_org and tr.active
       and (tr.org_id is null or tr.org_id = p_org)
    on conflict (town_id, trade_id) do nothing
    returning 1
  ) select count(*)::int into v from ins;
  return v;
end $$;

-- The main entry point. Adds the anchor town plus every town inside the
-- radius, sets allowed_states from the states actually present in that ring,
-- and seeds the work queue. Idempotent.
create or replace function add_coverage(
  p_org uuid, p_input text,
  p_radius double precision default null, p_added_by uuid default null
) returns integer
language plpgsql as $$
declare v_lat double precision; v_lng double precision;
        v_added int; v_radius double precision; v_states char(2)[];
begin
  select r.lat, r.lng into v_lat, v_lng from resolve_place(p_input) r limit 1;
  if v_lat is null then
    raise exception 'could not resolve %', p_input using errcode = '22023';
  end if;

  v_radius := coalesce(p_radius, setting_int(p_org, 'service_radius_miles', 25));

  -- Every state present in the ring. This single line is the border-market fix.
  select array_agg(distinct z.state_code order by z.state_code)
    into v_states
    from zips_within_radius(v_lat, v_lng, v_radius) z;

  with grouped as (
    select z.city, z.state_code,
           avg(z.lat) as lat, avg(z.lng) as lng,
           count(*)::int as zip_count,
           nullif(sum(z.population), 0)::int as population
      from zips_within_radius(v_lat, v_lng, v_radius) z
     group by z.city, z.state_code
  ), ins as (
    insert into towns (org_id, city, state_code, allowed_states, lat, lng,
                       zip_count, population, priority, source, added_by)
    select p_org, g.city, g.state_code, v_states, g.lat, g.lng,
           g.zip_count, g.population, town_priority(g.population, 0),
           'radius', p_added_by
      from grouped g
    on conflict (org_id, city, state_code) do update
       -- widen the allow-list if a later, larger radius reveals more states
       set allowed_states = (select array_agg(distinct s order by s)
                               from unnest(towns.allowed_states || excluded.allowed_states) s)
    returning (xmax = 0) as inserted
  ) select count(*) filter (where inserted)::int into v_added from ins;

  perform sync_town_trades(p_org);
  return v_added;
end $$;

-- Bulk: a whole state.  select add_state_coverage(org,'TX');
-- Bulk: the whole country:
--   select add_state_coverage(org, s) from (select distinct state_code from zip_codes) x(s);
create or replace function add_state_coverage(p_org uuid, p_state char(2))
returns integer
language plpgsql as $$
declare v_added int;
begin
  with grouped as (
    select z.city, z.state_code, avg(z.lat) lat, avg(z.lng) lng,
           count(*)::int zip_count, nullif(sum(z.population),0)::int population
      from zip_codes z where z.state_code = p_state
     group by z.city, z.state_code
  ), ins as (
    insert into towns (org_id, city, state_code, allowed_states, lat, lng,
                       zip_count, population, priority, source)
    select p_org, g.city, g.state_code, array[p_state]::char(2)[], g.lat, g.lng,
           g.zip_count, g.population, town_priority(g.population, 0), 'state'
      from grouped g
    on conflict (org_id, city, state_code) do nothing
    returning 1
  ) select count(*)::int into v_added from ins;

  perform sync_town_trades(p_org);
  return v_added;
end $$;

-- Attach properties to towns and refresh priority. Run after a property
-- import; property_count then dominates what gets searched first.
create or replace function refresh_property_counts(p_org uuid) returns integer
language plpgsql as $$
declare v int;
begin
  update properties p set town_id = t.id
    from towns t
   where p.org_id = p_org and p.town_id is null
     and t.org_id = p_org
     and lower(t.city) = lower(p.city) and t.state_code = p.state_code;

  with c as (
    select town_id, count(*)::int n from properties
     where org_id = p_org and town_id is not null group by town_id
  )
  update towns t
     set property_count = coalesce(c.n, 0),
         priority = town_priority(t.population, coalesce(c.n, 0))
    from c where t.id = c.town_id and t.org_id = p_org;

  update town_trades tt set priority = t.priority
    from towns t where tt.town_id = t.id and tt.org_id = p_org
     and tt.priority is distinct from t.priority;

  get diagnostics v = row_count;
  return v;
end $$;

-- ============================================================================
-- 019  Whole-state coverage, measured yield, and bulk outreach
--
-- Three things the live system turned out to need.
--
-- 1. STATE COVERAGE WITH A CAP
--    add_state_coverage() already existed but adds EVERY town in a state.
--    Texas has ~1,700 of them; at 20 trades and 2 phrasings that is 68,000
--    queries — 68 months of the free tier, most of it spent on hamlets with
--    no contractors. The cap makes "cover this state" mean "cover the N
--    biggest markets in it", which is what anyone actually wants.
--
-- 2. YIELD MEASURED FROM OUR OWN DATA
--    The New Search screen was predicting results from constants measured in
--    ONE market during the pilot. Now that there is real data, the estimate
--    should come from it, and should say plainly how thin the sample is.
--
-- 3. BULK OUTREACH
--    Marking forty contractors as emailed one dropdown at a time is how a
--    tracker stops being kept up to date.
-- ============================================================================

-- ------------------------------------------------------- state coverage
-- Top N towns by priority, which is property_count-dominant and then
-- population — so towns where we own homes come first automatically.
create or replace function add_state_coverage(
  p_org uuid, p_state char(2), p_top_n int default null
) returns integer
language plpgsql as $$
declare v_added int;
begin
  with grouped as (
    select z.city, z.state_code, avg(z.lat) lat, avg(z.lng) lng,
           count(*)::int zip_count, nullif(sum(z.population),0)::int population
      from zip_codes z where z.state_code = p_state
     group by z.city, z.state_code
  ), ranked as (
    select g.*, town_priority(g.population, 0) as priority
      from grouped g
     order by town_priority(g.population, 0) desc
     limit coalesce(p_top_n, 10000)
  ), ins as (
    insert into towns (org_id, city, state_code, allowed_states, lat, lng,
                       zip_count, population, priority, source)
    select p_org, r.city, r.state_code, array[p_state]::char(2)[], r.lat, r.lng,
           r.zip_count, r.population, r.priority, 'state'
      from ranked r
    on conflict (org_id, city, state_code) do nothing
    returning 1
  ) select count(*)::int into v_added from ins;

  perform sync_town_trades(p_org);
  return v_added;
end $$;

create or replace function estimate_state_coverage(
  p_org uuid, p_state char(2), p_top_n int default null
) returns table (new_towns int, new_town_trades int, queries int,
                 months_of_free_budget numeric, cost_if_rushed numeric)
language plpgsql stable as $$
declare v_tpl int; v_budget int; v_trades int;
begin
  v_tpl    := setting_int(p_org, 'templates_per_pass', 2);
  v_budget := setting_int(p_org, 'monthly_query_budget', 1000);
  select count(*)::int into v_trades from trades
   where active and (org_id is null or org_id = p_org);

  return query
  with grouped as (
    select z.city, z.state_code, nullif(sum(z.population),0)::int population
      from zip_codes z where z.state_code = p_state
     group by z.city, z.state_code
  ), ranked as (
    select g.* from grouped g
     order by town_priority(g.population, 0) desc
     limit coalesce(p_top_n, 10000)
  ), fresh as (
    select r.* from ranked r
     where not exists (select 1 from towns t
                        where t.org_id = p_org and t.city = r.city
                          and t.state_code = r.state_code)
  ), n as (select count(*)::int c from fresh)
  select n.c, n.c * v_trades, n.c * v_trades * v_tpl,
         round((n.c * v_trades * v_tpl)::numeric / nullif(v_budget,0), 1),
         round((n.c * v_trades * v_tpl)::numeric * 0.035, 2)
    from n;
end $$;

-- Every state that has postal data, with how much of it we already cover.
-- Backs a "where could we go next" picker without shipping a hardcoded list.
create or replace view state_catalog with (security_invoker = on) as
select z.state_code,
       count(distinct z.city)::int                        as towns_available,
       (select count(*)::int from towns t
         where t.state_code = z.state_code
           and t.org_id = current_org_id())               as towns_covered,
       sum(z.population)::bigint                          as population
  from zip_codes z
 group by z.state_code;

grant select on state_catalog to app;

-- ---------------------------------------------------------- measured yield
-- What OUR data says a town-trade is worth, rather than a pilot constant.
-- Deliberately exposes the sample size: a prediction from eleven searches
-- should be presented as a prediction from eleven searches.
create or replace view measured_yield with (security_invoker = on) as
with base as (
  select o.id as org_id,
         (select count(*)::int from town_trades tt
           where tt.org_id = o.id and tt.status in ('done','deferred'))  as searched,
         (select count(*)::int from vendors v
           where v.org_id = o.id and v.qualified)                        as vendors,
         (select count(*)::int from vendors v
           where v.org_id = o.id and v.qualified
             and exists (select 1 from crawl_queue q
                          where q.vendor_id = v.id and q.status in ('done','skipped'))
         )                                                               as crawled,
         (select count(distinct ve.vendor_id)::int
            from vendor_emails ve join vendors v on v.id = ve.vendor_id
           where v.org_id = o.id and ve.mx_valid)                        as contactable
    from organisations o
)
select b.org_id, b.searched, b.vendors, b.crawled, b.contactable,
       case when b.searched > 0
            then round(b.vendors::numeric / b.searched, 2) end   as vendors_per_town_trade,
       case when b.crawled > 0
            then round(b.contactable::numeric / b.crawled, 3) end as publish_rate,
       case when b.searched > 0 and b.crawled > 0
            then round((b.vendors::numeric / b.searched)
                     * (b.contactable::numeric / b.crawled), 2) end as emails_per_town_trade
  from base b;

grant select on measured_yield to app;

-- --------------------------------------------------------- bulk outreach
-- One statement for a whole selection.
--
-- IMPORTANT: this is reached through a SECURITY DEFINER wrapper, which means
-- RLS on `vendors` does NOT apply — the definer is the owner, and the owner
-- bypasses policies. The state scope therefore has to be written out by hand
-- here. It is not belt-and-braces; without it a state-scoped rep could mark
-- vendors in states they cannot even see, and a test caught exactly that.
create or replace function bulk_outreach(
  p_org uuid, p_vendors uuid[], p_status text, p_user uuid,
  p_date date default null
) returns integer
language plpgsql as $$
declare v_n int;
begin
  if p_status not in ('not_contacted','emailed','replied','bid_received','declined') then
    raise exception 'unknown status %', p_status using errcode = '22023';
  end if;

  insert into outreach (vendor_id, org_id, status, date_contacted, updated_by)
  select v.id, v.org_id, p_status,
         case when p_status = 'emailed' then coalesce(p_date, current_date) end,
         p_user
    from vendors v
   where v.id = any (p_vendors)
     and v.org_id = p_org
     -- The rep's state scope, restated because the definer bypasses RLS.
     -- current_state_scope() returns NULL for admins, and `x = any(NULL)` is
     -- NULL rather than true, so the null check is required, not tidy.
     and (current_state_scope() is null
          or v.state = any (current_state_scope()))
  on conflict (vendor_id) do update
     set status = excluded.status,
         -- Never overwrite a date that is already there: re-marking someone
         -- as emailed must not rewrite when you first contacted them.
         date_contacted = coalesce(outreach.date_contacted, excluded.date_contacted),
         updated_by = excluded.updated_by,
         updated_at = now();

  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- ---------------------------------------------------------- api wrappers
create or replace function api_add_state_coverage(p_state char(2), p_top_n int default null)
returns integer
language sql security definer set search_path = public, pg_temp as $$
  select add_state_coverage(api_org(), p_state, p_top_n)
$$;

create or replace function api_estimate_state_coverage(p_state char(2), p_top_n int default null)
returns table (new_towns int, new_town_trades int, queries int,
               months_of_free_budget numeric, cost_if_rushed numeric)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from estimate_state_coverage(api_org(), p_state, p_top_n)
$$;

create or replace function api_bulk_outreach(
  p_vendors uuid[], p_status text, p_date date default null
) returns integer
language sql security definer set search_path = public, pg_temp as $$
  select bulk_outreach(api_org(), p_vendors, p_status, app_user_id(), p_date)
$$;

do $$
declare
  api_fns text[] := array['api_add_state_coverage', 'api_estimate_state_coverage',
                          'api_bulk_outreach'];
  owner_fns text[] := array['add_state_coverage', 'estimate_state_coverage',
                            'bulk_outreach'];
  r record; n int := 0;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public' and p.proname = any (owner_fns)
  loop execute format('revoke all on function %s from public, app', r.sig); end loop;

  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public' and p.proname = any (api_fns)
  loop
    execute format('grant execute on function %s to app', r.sig);
    n := n + 1;
  end loop;

  if n < cardinality(api_fns) then
    raise exception 'expected % API functions, granted %', cardinality(api_fns), n;
  end if;
end $$;

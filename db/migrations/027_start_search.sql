-- ============================================================================
-- 027 — one button: resolve, create coverage, size the run, start it.
--
-- Until now starting a search took two decisions on two pages. Adding a market
-- was free and searching it cost money, and nothing on screen said which was
-- which. This collapses both into start_search(), which does in one
-- transaction what the operator always meant by "search Houston":
--
--   resolve Houston -> create the towns in its radius -> queue the trades ->
--   reserve exactly enough budget -> start the job
--
-- Either all of that happens or none of it does. A half-done version of this
-- sequence is the worst outcome available: towns created, budget reserved,
-- no job to spend it.
--
-- This is a NEW file rather than an edit to 026 because 026 may already be
-- applied, and an applied migration is never re-run.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- How big is this run, really?
--
-- Three ceilings, and the smallest wins:
--
--   total       what the selection actually contains
--   wanted      what the email target works out to, via the measured yield
--   affordable  what is left in the monthly budget
--
-- The target is expressed in emails but the cap is applied in SEARCHES. That
-- is deliberate. Stopping the instant the thousandth email arrived would
-- abandon a town mid-search with its budget partly spent, and a half-searched
-- town is indistinguishable from a finished one next time you look at it.
-- Dividing by the measured yield keeps towns whole.
--
-- With no measured yield there is nothing to divide by, so the target is
-- ignored rather than guessed at. A confident number derived from no data is
-- worse than no number.
--
-- Lives in its own function because BOTH the estimate and the start need it.
-- When they were computed separately the screen said 40 searches and the job
-- reserved budget for 200.
-- ----------------------------------------------------------------------------
create or replace function plan_searches(
  p_total int, p_per int, p_target int, p_yield numeric, p_remaining int
) returns int language sql immutable as $$
  select greatest(0, least(
    coalesce(p_total, 0),
    case when p_target > 0 and p_yield is not null and p_yield > 0
         then ceil(p_target::numeric / p_yield)::int
         else coalesce(p_total, 0) end,
    floor(coalesce(p_remaining, 0)::numeric / greatest(1, p_per))::int
  ));
$$;

-- ----------------------------------------------------------------------------
-- estimate_search gains the target and reports the sized run.
--
-- Return type changes, so this is a drop and recreate rather than a replace.
-- ----------------------------------------------------------------------------
drop function if exists api_estimate_search(int, int, text[], text[], uuid[], text, double precision);
drop function if exists estimate_search(uuid, int, int, text[], text[], uuid[], text, double precision);

create or replace function estimate_search(
  p_org uuid,
  p_templates int default null,
  p_max_pages int default null,
  p_trades text[] default null,        -- trade_key OR id, see trade_selected
  p_states text[] default null,
  p_towns uuid[] default null,
  p_location text default null,
  p_radius double precision default null,
  p_target_emails int default 0
) returns table (
  resolved_city text,
  resolved_region text,
  location_ok boolean,
  new_towns int,
  existing_town_trades int,
  new_town_trades int,
  total_town_trades int,
  per_town_trade int,
  queries int,
  -- What would actually run, after the target and the budget are applied.
  planned_searches int,
  planned_queries int,
  capped_by text                      -- 'target' | 'budget' | 'nothing'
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
  v_total int;
  v_yield numeric;
  v_remaining int;
  v_planned int;
  v_wanted int;
  v_affordable int;
  v_capped text;
begin
  v_tpl    := coalesce(p_templates, setting_int(p_org, 'templates_per_pass', 2));
  v_pages  := greatest(1, least(3, coalesce(p_max_pages,
                setting_int(p_org, 'max_pages', 1))));
  v_per    := v_tpl * v_pages;
  v_radius := coalesce(p_radius, setting_int(p_org, 'service_radius_miles', 25));

  select count(*)::int into v_trade_count
    from trades t
   where t.active and (t.org_id is null or t.org_id = p_org)
     and trade_selected(t.trade_key, t.id, p_trades);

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

  if p_location is not null and btrim(p_location) <> '' then
    select r.city, r.state_code, r.lat, r.lng
      into v_city, v_region, v_lat, v_lng
      from resolve_place(v_country, p_location) r limit 1;

    if v_lat is null then
      return query select null::text, null::text, false,
                          0, 0, 0, 0, v_per, 0, 0, 0, 'nothing'::text;
      return;
    end if;

    select count(*)::int into v_new_towns
      from (
        select distinct z.city, z.state_code
          from zips_within_radius(v_country, v_lat, v_lng, v_radius) z
      ) ring
     where not exists (
       select 1 from towns t
        where t.org_id = p_org and t.country = v_country
          and t.city = ring.city and t.state_code = ring.state_code);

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

  v_total := v_existing + (v_new_towns * v_trade_count);

  select m.emails_per_town_trade into v_yield
    from measured_yield m where m.org_id = p_org;

  v_remaining := greatest(0,
    setting_int(p_org, 'monthly_query_budget', 1000)
    - coalesce((select u.queries_used from api_usage u
                 where u.org_id = p_org
                   and u.year_month = to_char(now(),'YYYY-MM')), 0));

  v_planned := plan_searches(v_total, v_per, coalesce(p_target_emails, 0),
                             v_yield, v_remaining);

  -- Which ceiling actually bound, so the screen can say so in words rather
  -- than leaving someone to work out why 200 became 40.
  v_wanted := case when coalesce(p_target_emails,0) > 0
                    and v_yield is not null and v_yield > 0
                   then ceil(p_target_emails::numeric / v_yield)::int end;
  v_affordable := floor(v_remaining::numeric / greatest(1, v_per))::int;

  v_capped := case
    when v_planned >= v_total then 'nothing'
    when v_affordable <= coalesce(v_wanted, v_total) then 'budget'
    else 'target' end;

  return query select
    v_city, v_region,
    (p_location is null or btrim(p_location) = '' or v_lat is not null),
    v_new_towns, v_existing, v_new_towns * v_trade_count, v_total,
    v_per, v_total * v_per,
    v_planned, v_planned * v_per, v_capped;
end $$;

create or replace function api_estimate_search(
  p_templates int default null, p_max_pages int default null,
  p_trades text[] default null, p_states text[] default null,
  p_towns uuid[] default null,
  p_location text default null, p_radius double precision default null,
  p_target_emails int default 0
) returns table (
  resolved_city text, resolved_region text, location_ok boolean,
  new_towns int, existing_town_trades int, new_town_trades int,
  total_town_trades int, per_town_trade int, queries int,
  planned_searches int, planned_queries int, capped_by text
)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from estimate_search(api_org(), p_templates, p_max_pages,
                                p_trades, p_states, p_towns, p_location,
                                p_radius, p_target_emails)
$$;

-- ----------------------------------------------------------------------------
-- Remove the stale 7-argument start_sweep_filtered.
--
-- 020 added an 8th parameter (p_states) with a default, and left 018's
-- 7-argument version in place. Two overloads where one is dead: every
-- 7-argument call is now ambiguous and fails at RUNTIME with "function ... is
-- not unique", which is why the existing callers were quietly rewritten in 020
-- rather than the old definition being dropped.
--
-- Dropping it means the next person to call this function gets one answer.
-- ----------------------------------------------------------------------------
drop function if exists start_sweep_filtered(uuid, uuid, int, int, int, uuid[], uuid[]);

-- ----------------------------------------------------------------------------
-- The one button.
--
-- Note the ordering: coverage is created BEFORE the run is sized, because a
-- location that adds twelve new towns changes what there is to search. Sizing
-- first would price a search of towns that did not exist yet and then start a
-- job against towns that now do.
-- ----------------------------------------------------------------------------
create or replace function start_search(
  p_org uuid,
  p_created_by uuid default null,
  p_templates int default null,
  p_max_pages int default null,
  p_trades text[] default null,
  p_location text default null,
  p_radius double precision default null,
  p_target_emails int default 0
) returns table (
  job_id uuid,
  new_towns int,
  searches int,
  queries_granted int,
  capped_by text
)
language plpgsql as $$
declare
  v_country char(2) := org_country(p_org);
  v_radius double precision;
  v_lat double precision; v_lng double precision;
  v_new_towns int := 0;
  v_town_ids uuid[];
  v_trade_ids uuid[];
  v_est record;
  v_job search_jobs;
begin
  v_radius := coalesce(p_radius, setting_int(p_org, 'service_radius_miles', 25));

  -- 1. A location means "create this market if we do not hold it". Free, and
  --    the only write that happens before the budget is touched.
  if p_location is not null and btrim(p_location) <> '' then
    select r.lat, r.lng into v_lat, v_lng
      from resolve_place(v_country, p_location) r limit 1;
    if v_lat is null then
      raise exception 'could not find % in %', p_location, v_country
        using errcode = '22023';
    end if;

    v_new_towns := add_coverage(p_org, p_location, v_radius, p_created_by);

    -- Scope the sweep to the ring. Without this, typing a town would search
    -- every market the org holds — the single most expensive possible
    -- misreading of "search Houston".
    select array_agg(t.id) into v_town_ids
      from towns t
     where t.org_id = p_org and t.country = v_country
       and exists (
         select 1 from zips_within_radius(v_country, v_lat, v_lng, v_radius) z
          where z.city = t.city and z.state_code = t.state_code);
  end if;

  -- 2. Trades arrive as keys from the form and as ids from everything older.
  if p_trades is not null and cardinality(p_trades) > 0 then
    select array_agg(t.id) into v_trade_ids
      from trades t
     where t.active and (t.org_id is null or t.org_id = p_org)
       and trade_selected(t.trade_key, t.id, p_trades);
    if v_trade_ids is null then
      raise exception 'none of those trades exist' using errcode = 'P0002';
    end if;
  end if;

  -- 3. Size it, using the same function the estimate used.
  select * into v_est
    from estimate_search(p_org, p_templates, p_max_pages, p_trades, null,
                         v_town_ids, null, v_radius, p_target_emails);

  if v_est.planned_searches = 0 then
    raise exception 'nothing to search — everything selected is already done, or the budget is spent'
      using errcode = 'P0002';
  end if;

  -- 4. Start exactly that many. start_sweep_filtered reserves budget for the
  --    cap and no more, so the searches we are not running this month are not
  --    paid for this month either.
  -- All eight arguments named, so this cannot become ambiguous again if a
  -- later migration adds a ninth with a default.
  v_job := start_sweep_filtered(
    p_org              => p_org,
    p_created_by       => p_created_by,
    p_templates        => p_templates,
    p_max_town_trades  => v_est.planned_searches,
    p_max_pages        => p_max_pages,
    p_trades           => v_trade_ids,
    p_towns            => v_town_ids,
    p_states           => null);

  return query select v_job.id, v_new_towns, v_est.planned_searches,
                      v_job.queries_granted, v_est.capped_by;
end $$;

create or replace function api_start_search(
  p_templates int default null,
  p_max_pages int default null,
  p_trades text[] default null,
  p_location text default null,
  p_radius double precision default null,
  p_target_emails int default 0
) returns table (
  job_id uuid, new_towns int, searches int,
  queries_granted int, capped_by text
)
language sql security definer set search_path = public, pg_temp as $$
  select * from start_search(api_org(), app_user_id(), p_templates, p_max_pages,
                             p_trades, p_location, p_radius, p_target_emails)
$$;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('api_estimate_search','api_start_search')
  loop execute format('grant execute on function %s to app', r.sig); end loop;
end $$;

-- The plain functions stay owner-only. Everything the API reaches goes through
-- an api_* wrapper that derives the org from the session rather than from a
-- parameter, because a parameter is something a bug can get wrong.
revoke all on function estimate_search(uuid, int, int, text[], text[], uuid[], text, double precision, int) from public;
revoke all on function start_search(uuid, uuid, int, int, text[], text, double precision, int) from public;

-- ============================================================================
-- 018  Targeted searches, town management, and deepening a past search
--
-- Until now a sweep meant "work down the whole queue, highest priority first".
-- That is the right default and it stays the default. But it cannot express
-- the things people actually ask for:
--
--   "just search plumbers"           -> filter by trade
--   "just do the Fargo towns"        -> filter by town
--   "stop searching Barnesville"     -> take a town out without deleting data
--   "go deeper on that last search"  -> re-run its towns with more phrasings
--
-- All of it is queue manipulation, not new search capability, so none of it
-- changes what a query costs — only which ones get bought.
-- ============================================================================

-- ------------------------------------------------------ targeted sweep
-- A superset of start_sweep_job: p_trades / p_towns NULL means "no filter",
-- which reproduces the old behaviour exactly. Kept as a separate function
-- rather than more optional arguments on the original, because the original
-- is what the worker CLI calls and it should not change shape underneath it.
create or replace function start_sweep_filtered(
  p_org uuid, p_created_by uuid default null, p_templates int default null,
  p_max_town_trades int default 10000, p_max_pages int default null,
  p_trades uuid[] default null, p_towns uuid[] default null
) returns search_jobs
language plpgsql as $$
declare
  v_tpl int; v_pages int; v_per int;
  v_want int; v_granted int; v_job search_jobs; v_n int;
begin
  v_tpl   := coalesce(p_templates, setting_int(p_org, 'templates_per_pass', 2));
  v_pages := coalesce(p_max_pages, setting_int(p_org, 'max_pages', 1));
  v_pages := greatest(1, least(3, v_pages));
  v_per   := v_tpl * v_pages;

  select count(*)::int into v_n
    from town_trades tt
   where tt.org_id = p_org and tt.status in ('pending','deferred')
     and (p_trades is null or tt.trade_id = any (p_trades))
     and (p_towns  is null or tt.town_id  = any (p_towns));

  v_n := least(v_n, p_max_town_trades);
  if v_n = 0 then
    raise exception 'no pending town-trades match that selection'
      using errcode = 'P0002';
  end if;

  v_want    := v_n * v_per;
  v_granted := reserve_query_budget(p_org, v_want);

  if v_granted < v_per then
    if v_granted > 0 then perform release_query_budget(p_org, v_granted); end if;
    raise exception 'monthly query budget exhausted' using errcode = 'P0003';
  end if;

  if v_granted % v_per <> 0 then
    perform release_query_budget(p_org, v_granted % v_per);
    v_granted := v_granted - (v_granted % v_per);
  end if;

  insert into search_jobs (org_id, status, templates, max_pages, queries_granted,
                           created_by, min_rating, min_reviews, max_crawl, started_at)
  values (p_org, 'running', v_tpl, v_pages, v_granted, p_created_by,
          setting_int(p_org,'min_rating',43)::numeric / 10,
          setting_int(p_org,'min_reviews',25),
          setting_int(p_org,'max_crawl',120), now())
  returning * into v_job;

  insert into job_town_trades (job_id, town_trade_id)
  select v_job.id, tt.id
    from town_trades tt
    join trades tr on tr.id = tt.trade_id
   where tt.org_id = p_org and tt.status in ('pending','deferred')
     and (p_trades is null or tt.trade_id = any (p_trades))
     and (p_towns  is null or tt.town_id  = any (p_towns))
   order by tt.priority desc, tr.sort_order, tt.id
   limit (v_granted / v_per);

  return v_job;
end $$;

-- ------------------------------------------------------------ estimating
-- What a given selection would cost, without reserving anything. The New
-- Search screen calls this on every change of the filters, so it is a plain
-- count and nothing else.
create or replace function estimate_sweep(
  p_org uuid, p_templates int default null, p_max_pages int default null,
  p_trades uuid[] default null, p_towns uuid[] default null
) returns table (matching int, per_town_trade int, queries int)
language sql stable as $$
  select n.c,
         t.tpl * t.pages,
         n.c * t.tpl * t.pages
    from (select coalesce(p_templates, setting_int(p_org,'templates_per_pass',2)) as tpl,
                 greatest(1, least(3, coalesce(p_max_pages,
                   setting_int(p_org,'max_pages',1))))                            as pages) t,
         (select count(*)::int as c from town_trades tt
           where tt.org_id = p_org and tt.status in ('pending','deferred')
             and (p_trades is null or tt.trade_id = any (p_trades))
             and (p_towns  is null or tt.town_id  = any (p_towns))) n
$$;

-- ------------------------------------------------------- town management
-- Deliberately NOT a delete. Removing a town would orphan the vendors found
-- there and destroy the record of what you already paid Google for. "Skip"
-- takes it out of the queue, which is the thing people actually want when
-- they say "remove", and it is reversible.
create or replace function set_town_active(
  p_org uuid, p_town uuid, p_active boolean
) returns integer
language plpgsql as $$
declare v_n int;
begin
  if p_active then
    update town_trades set status = 'pending', error = null
     where org_id = p_org and town_id = p_town and status = 'skipped';
  else
    update town_trades set status = 'skipped'
     where org_id = p_org and town_id = p_town and status in ('pending','deferred');
  end if;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- A town with no vendors and no spend was a mistake — a typo'd ZIP, a radius
-- that was too wide. That one can go completely.
create or replace function delete_town(p_org uuid, p_town uuid)
returns boolean
language plpgsql as $$
declare v_vendors int; v_spent int;
begin
  select count(*)::int into v_vendors from vendors where town_id = p_town;
  select coalesce(sum(queries_spent),0)::int into v_spent
    from town_trades where town_id = p_town;

  if v_vendors > 0 or v_spent > 0 then
    raise exception
      'That town has % vendors and % queries spent. Skip it instead — deleting would destroy work you paid for.',
      v_vendors, v_spent using errcode = '23503';
  end if;

  delete from town_trades where org_id = p_org and town_id = p_town;
  delete from towns where org_id = p_org and id = p_town;
  return found;
end $$;

-- --------------------------------------------------------------- deepen
-- A shallow pass leaves its town-trades 'deferred' (see finish_town_trade),
-- which already means "eligible for a deeper pass". So deepening is simply a
-- targeted sweep over the towns a previous job touched, with more phrasings.
-- Nothing is re-searched that was already exhausted at 7 templates.
create or replace function deepen_job(
  p_org uuid, p_job uuid, p_created_by uuid default null, p_templates int default 7
) returns search_jobs
language plpgsql as $$
declare v_towns uuid[]; v_trades uuid[];
begin
  select array_agg(distinct tt.town_id), array_agg(distinct tt.trade_id)
    into v_towns, v_trades
    from job_town_trades x
    join town_trades tt on tt.id = x.town_trade_id
   where x.job_id = p_job and tt.org_id = p_org;

  if v_towns is null then
    raise exception 'that job has no town-trades' using errcode = 'P0002';
  end if;

  return start_sweep_filtered(p_org, p_created_by, p_templates, 10000, null,
                              v_trades, v_towns);
end $$;

-- ---------------------------------------------------------- api wrappers
-- Same rule as 015: the API calls only wrappers that derive the org from the
-- session, so no caller can name someone else's tenant.
drop function if exists api_start_sweep(int, int, int);

create or replace function api_start_sweep(
  p_templates int default null, p_max_town_trades int default 10000,
  p_max_pages int default null,
  p_trades uuid[] default null, p_towns uuid[] default null
) returns search_jobs
language sql security definer set search_path = public, pg_temp as $$
  select * from start_sweep_filtered(api_org(), app_user_id(), p_templates,
                                     p_max_town_trades, p_max_pages,
                                     p_trades, p_towns)
$$;

create or replace function api_estimate_sweep(
  p_templates int default null, p_max_pages int default null,
  p_trades uuid[] default null, p_towns uuid[] default null
) returns table (matching int, per_town_trade int, queries int)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from estimate_sweep(api_org(), p_templates, p_max_pages, p_trades, p_towns)
$$;

create or replace function api_set_town_active(p_town uuid, p_active boolean)
returns integer
language sql security definer set search_path = public, pg_temp as $$
  select set_town_active(api_org(), p_town, p_active)
$$;

create or replace function api_delete_town(p_town uuid) returns boolean
language sql security definer set search_path = public, pg_temp as $$
  select delete_town(api_org(), p_town)
$$;

create or replace function api_deepen_job(p_job uuid, p_templates int default 7)
returns search_jobs
language sql security definer set search_path = public, pg_temp as $$
  select * from deepen_job(api_org(), p_job, app_user_id(), p_templates)
$$;

-- ------------------------------------------------------------------ grants
-- Explicit, and only the wrappers. 015 revoked default PUBLIC execute, so
-- anything not listed here is unreachable from the app role.
do $$
declare
  api_fns text[] := array['api_start_sweep', 'api_estimate_sweep',
                          'api_set_town_active', 'api_delete_town',
                          'api_deepen_job'];
  owner_fns text[] := array['start_sweep_filtered', 'estimate_sweep',
                            'set_town_active', 'delete_town', 'deepen_job'];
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

-- Town-trade detail for the job history and the coverage drill-down.
create or replace view job_detail with (security_invoker = on) as
select x.job_id, x.id as job_town_trade_id, x.status, x.templates_run,
       x.queries_spent, x.places_returned, x.qualified, x.error, x.finished_at,
       t.id as town_id, t.city, t.state_code,
       tr.id as trade_id, tr.label as trade,
       (select count(*)::int from vendors v
         where v.town_id = t.id and v.trade_id = tr.id and v.qualified) as vendors_now
  from job_town_trades x
  join town_trades tt on tt.id = x.town_trade_id
  join towns  t  on t.id  = tt.town_id
  join trades tr on tr.id = tt.trade_id;

grant select on job_detail to app;

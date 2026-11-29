-- ============================================================================
-- 020  Worker heartbeat, state targeting, and per-search vendor filtering
--
-- Three changes, all driven by using the thing.
--
-- 1. WORKER HEALTH
--    A job sitting at 0% looks identical to a job that is running slowly. The
--    difference — is anything alive to work it — was only answerable by SSH.
--    The worker now writes a heartbeat row; the UI reads it.
--
--    Deliberately a table the worker WRITES to rather than a systemd query
--    over an API. A web request that can control systemd is a web request that
--    can escalate to root, and the health question does not need that.
--
-- 2. STATE TARGETING
--    "Search HVAC across Texas and Arizona" is how anyone thinks at national
--    scale. Town ids were the wrong unit for a country.
--
-- 3. VENDORS BY SEARCH
--    Which contractors did that search produce? vendors.first_seen_job_id has
--    always held the answer; nothing exposed it.
-- ============================================================================

create table worker_heartbeat (
  id           text primary key default 'worker',
  hostname     text,
  pid          integer,
  version      text,
  started_at   timestamptz not null default now(),
  beat_at      timestamptz not null default now(),
  state        text not null default 'idle'
               check (state in ('idle','sweeping','crawling','stopping')),
  current_job  uuid references search_jobs(id) on delete set null,
  note         text
);

-- Exactly one row. The worker is a singleton by design — two sweeps at once
-- would each hold a slice of the monthly budget while competing for the same
-- Places quota, and a rate-limit error is billed the same as a result.
comment on table worker_heartbeat is
  'Single row, id = ''worker''. Written by the worker daemon every few seconds
   so the UI can tell "nothing is running" apart from "running slowly".';

alter table worker_heartbeat enable row level security;
-- No tenant content: it describes the process, not anyone''s data.
create policy heartbeat_read on worker_heartbeat for select to app using (true);
grant select on worker_heartbeat to app;

create or replace function worker_beat(
  p_state text, p_job uuid default null, p_note text default null,
  p_hostname text default null, p_pid int default null, p_version text default null
) returns void
language sql as $$
  insert into worker_heartbeat (id, hostname, pid, version, state, current_job, note)
  values ('worker', p_hostname, p_pid, p_version, p_state, p_job, p_note)
  on conflict (id) do update
     set beat_at = now(), state = excluded.state,
         current_job = excluded.current_job, note = excluded.note,
         hostname = coalesce(excluded.hostname, worker_heartbeat.hostname),
         pid = coalesce(excluded.pid, worker_heartbeat.pid),
         version = coalesce(excluded.version, worker_heartbeat.version),
         -- started_at only moves when the PID changes, so "up since" means
         -- what it says rather than "since the last heartbeat".
         started_at = case when worker_heartbeat.pid is distinct from excluded.pid
                           then now() else worker_heartbeat.started_at end
$$;

revoke all on function worker_beat(text, uuid, text, text, int, text) from public, app;

-- What the UI asks. 30 seconds is six missed beats at the 5-second poll —
-- long enough not to flicker during a long Places call, short enough that a
-- stopped worker is obvious before someone starts a search.
create or replace view worker_status with (security_invoker = on) as
select h.state,
       h.beat_at,
       h.started_at,
       h.hostname,
       h.note,
       h.current_job,
       extract(epoch from (now() - h.beat_at))::int as seconds_since_beat,
       (now() - h.beat_at) < interval '30 seconds'  as alive
  from worker_heartbeat h
 where h.id = 'worker';

grant select on worker_status to app;

-- ------------------------------------------------------- state targeting
create or replace function start_sweep_filtered(
  p_org uuid, p_created_by uuid default null, p_templates int default null,
  p_max_town_trades int default 10000, p_max_pages int default null,
  p_trades uuid[] default null, p_towns uuid[] default null,
  p_states char(2)[] default null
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
    from town_trades tt join towns tn on tn.id = tt.town_id
   where tt.org_id = p_org and tt.status in ('pending','deferred')
     and (p_trades is null or tt.trade_id = any (p_trades))
     and (p_towns  is null or tt.town_id  = any (p_towns))
     and (p_states is null or tn.state_code = any (p_states));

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
    join towns  tn on tn.id = tt.town_id
   where tt.org_id = p_org and tt.status in ('pending','deferred')
     and (p_trades is null or tt.trade_id = any (p_trades))
     and (p_towns  is null or tt.town_id  = any (p_towns))
     and (p_states is null or tn.state_code = any (p_states))
   order by tt.priority desc, tr.sort_order, tt.id
   limit (v_granted / v_per);

  return v_job;
end $$;

create or replace function estimate_sweep(
  p_org uuid, p_templates int default null, p_max_pages int default null,
  p_trades uuid[] default null, p_towns uuid[] default null,
  p_states char(2)[] default null
) returns table (matching int, per_town_trade int, queries int)
language sql stable as $$
  select n.c, t.tpl * t.pages, n.c * t.tpl * t.pages
    from (select coalesce(p_templates, setting_int(p_org,'templates_per_pass',2)) as tpl,
                 greatest(1, least(3, coalesce(p_max_pages,
                   setting_int(p_org,'max_pages',1))))                            as pages) t,
         (select count(*)::int as c
            from town_trades tt join towns tn on tn.id = tt.town_id
           where tt.org_id = p_org and tt.status in ('pending','deferred')
             and (p_trades is null or tt.trade_id = any (p_trades))
             and (p_towns  is null or tt.town_id  = any (p_towns))
             and (p_states is null or tn.state_code = any (p_states))) n
$$;

drop function if exists api_start_sweep(int, int, int, uuid[], uuid[]);
drop function if exists api_estimate_sweep(int, int, uuid[], uuid[]);

create or replace function api_start_sweep(
  p_templates int default null, p_max_town_trades int default 10000,
  p_max_pages int default null, p_trades uuid[] default null,
  p_towns uuid[] default null, p_states char(2)[] default null
) returns search_jobs
language sql security definer set search_path = public, pg_temp as $$
  select * from start_sweep_filtered(api_org(), app_user_id(), p_templates,
                                     p_max_town_trades, p_max_pages,
                                     p_trades, p_towns, p_states)
$$;

create or replace function api_estimate_sweep(
  p_templates int default null, p_max_pages int default null,
  p_trades uuid[] default null, p_towns uuid[] default null,
  p_states char(2)[] default null
) returns table (matching int, per_town_trade int, queries int)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from estimate_sweep(api_org(), p_templates, p_max_pages,
                               p_trades, p_towns, p_states)
$$;

-- deepen_job calls the 7-arg form by position; re-point it at the new one.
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
                              v_trades, v_towns, null);
end $$;

-- ---------------------------------------------------- searches, summarised
-- One row per search with what it actually produced, so the contractor list
-- can offer "from this search" without a second round trip per job.
create or replace view search_summary with (security_invoker = on) as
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

do $$
declare
  api_fns text[] := array['api_start_sweep', 'api_estimate_sweep'];
  owner_fns text[] := array['start_sweep_filtered', 'estimate_sweep', 'deepen_job'];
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

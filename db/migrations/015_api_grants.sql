-- ============================================================================
-- 015  The API write path
--
-- Two problems surfaced the moment the REST API called the same functions the
-- worker calls.
--
-- 1. EXECUTE PRIVILEGES
--    009 ran `grant execute on all functions in schema public to app`, which
--    only covered functions existing AT THAT MOMENT. Everything created in
--    011-014 got PUBLIC execute by default, and 012/013/014 then revoked that
--    from public without granting it to app. start_sweep_job, requalify and
--    requeue_newly_qualified were callable by nobody but the owner. The worker
--    connects as owner, so Days 3 and 4 never noticed.
--
-- 2. RLS ASSUMED THE APP ONLY READS
--    009's policies give `app` SELECT on search_jobs, job_town_trades,
--    crawl_queue, api_usage and town_trades, and writes only through the
--    worker's owner connection. That was right when the API was four auth
--    endpoints. Day 5 makes the API start sweeps, add coverage and requeue
--    crawls, and every one of those failed with
--    "new row violates row-level security policy".
--
-- The fix is NOT to loosen the policies. Granting `app` blanket INSERT on
-- api_usage would let a bug — or a compromised token — mint query budget.
--
-- Instead: the privileged functions stay owner-only, and the API calls thin
-- SECURITY DEFINER wrappers that take NO org parameter. The org is derived
-- from current_org_id(), i.e. from the session's authenticated user, so it
-- cannot be spoofed by passing someone else's uuid. The wrapper is the
-- narrow, audited hole through the wall; the wall itself stays up.
-- ============================================================================

-- Fail loudly rather than silently operating on NULL, which in SQL would
-- quietly match nothing and look like "no results" instead of "not logged in".
create or replace function api_org() returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v uuid := current_org_id();
begin
  if v is null then
    raise exception 'no authenticated user on this connection'
      using errcode = '42501';
  end if;
  return v;
end $$;

-- ------------------------------------------------------------------ coverage
create or replace function api_estimate_coverage(
  p_input text, p_radius double precision default null
) returns table (
  new_towns integer, new_town_trades integer, queries integer,
  months_of_free_budget numeric, cost_if_rushed numeric
)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from estimate_coverage(api_org(), p_input, p_radius)
$$;

create or replace function api_add_coverage(
  p_input text, p_radius double precision default null
) returns integer
language sql security definer set search_path = public, pg_temp as $$
  select add_coverage(api_org(), p_input, p_radius, app_user_id())
$$;

-- ---------------------------------------------------------------------- jobs
create or replace function api_start_sweep(
  p_templates int default null, p_max_town_trades int default 10000,
  p_max_pages int default null
) returns search_jobs
language sql security definer set search_path = public, pg_temp as $$
  select * from start_sweep_job(api_org(), app_user_id(), p_templates,
                                p_max_town_trades, p_max_pages)
$$;

-- ---------------------------------------------------------------- thresholds
create or replace function api_requalify()
returns table (now_qualified int, now_rejected int, unchanged int)
language sql security definer set search_path = public, pg_temp as $$
  select * from requalify(api_org())
$$;

create or replace function api_requeue_newly_qualified() returns integer
language sql security definer set search_path = public, pg_temp as $$
  select requeue_newly_qualified(api_org(), null)
$$;

-- --------------------------------------------------------------- cancel_job
-- cancel_job already derived the org itself, but it only ever set a flag and
-- left the refund to the worker's finish_job. A job that no worker has picked
-- up (heartbeat_at is null) has no worker to do that, so its entire grant was
-- stranded until the monthly reset — the exact budget the whole design is
-- built to protect.
create or replace function cancel_job(p_job uuid) returns search_jobs
language plpgsql security definer set search_path = public, pg_temp as $$
declare j search_jobs; v_refund int;
begin
  update search_jobs
     set cancel_requested = true,
         status = case
                    -- Never claimed: nothing is running, so finish it here.
                    when status = 'pending' or heartbeat_at is null then 'cancelled'
                    else status
                  end,
         finished_at = case
                    when status = 'pending' or heartbeat_at is null then now()
                    else finished_at
                  end
   where id = p_job and org_id = current_org_id() and status in ('pending','running')
  returning * into j;

  if not found then
    raise exception 'job not found or not cancellable' using errcode = '42501';
  end if;

  if j.status = 'cancelled' then
    v_refund := greatest(0, j.queries_granted - j.queries_spent);
    if v_refund > 0 then perform release_query_budget(j.org_id, v_refund); end if;
    -- Release the queued town-trades so a later job can pick them up.
    update job_town_trades set status = 'skipped', finished_at = now()
     where job_id = j.id and status = 'pending';
  end if;

  return j;
end $$;

-- ------------------------------------------------------------------- grants
do $$
declare
  -- Wrappers plus the genuinely read-only helpers. Everything here either
  -- derives its org from the session or cannot write.
  api_fns text[] := array[
    'api_org', 'api_estimate_coverage', 'api_add_coverage', 'api_start_sweep',
    'api_requalify', 'api_requeue_newly_qualified', 'cancel_job',
    'resolve_place', 'setting_int', 'town_priority',
    'zips_within_radius', 'miles_between'
  ];
  -- Owner-only: the worker's claim/finish path, the budget primitives, and the
  -- org-parameterised originals now reachable only through the wrappers above.
  privileged_fns text[] := array[
    'claim_next_town_trade', 'finish_town_trade', 'claim_crawl_batch',
    'record_crawl_result', 'finish_job', 'reap_stale_claims',
    'refresh_property_counts', 'reserve_query_budget', 'release_query_budget',
    'start_sweep_job', 'add_coverage', 'sync_town_trades',
    'requalify', 'requeue_newly_qualified', 'estimate_coverage'
  ];
  r record;
  n int := 0;
begin
  for r in
    select p.oid::regprocedure::text as sig
      from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
     where ns.nspname = 'public' and p.proname = any (privileged_fns)
  loop
    execute format('revoke all on function %s from public, app', r.sig);
  end loop;

  for r in
    select p.oid::regprocedure::text as sig
      from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
     where ns.nspname = 'public' and p.proname = any (api_fns)
  loop
    execute format('grant execute on function %s to app', r.sig);
    n := n + 1;
  end loop;

  -- Every name must have matched something. A typo would otherwise leave an
  -- endpoint broken and this migration green.
  if n < cardinality(api_fns) then
    raise exception 'expected at least % API functions, granted %',
      cardinality(api_fns), n;
  end if;
end $$;

-- Stop the next function from inheriting PUBLIC execute by accident. New
-- functions now start with no privileges and must be granted deliberately —
-- a blanket grant is what created this hole in the first place.
alter default privileges in schema public revoke execute on functions from public;

-- --------------------------------------------------------------- consistency
-- threshold_preview hard-coded 4.3 as the rating floor while every other
-- filter reads settings. Lower min_rating and the preview silently lied.
drop view if exists threshold_preview;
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

grant select on threshold_preview to app;

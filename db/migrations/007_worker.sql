-- ============================================================================
-- 007  Worker RPCs — every claim is atomic
-- ============================================================================

-- Start a sweep. Reserves budget FIRST, then claims only as many town-trades
-- as that budget covers. A job can never be created that it cannot pay for.
create or replace function start_sweep_job(
  p_org uuid, p_created_by uuid default null,
  p_templates int default null, p_max_town_trades int default 10000
) returns search_jobs
language plpgsql as $$
declare v_tpl int; v_want int; v_granted int; v_job search_jobs; v_n int;
begin
  v_tpl := coalesce(p_templates, setting_int(p_org, 'templates_per_pass', 2));

  select count(*)::int into v_n from town_trades
   where org_id = p_org and status in ('pending','deferred');
  v_n := least(v_n, p_max_town_trades);
  if v_n = 0 then
    raise exception 'no pending town-trades' using errcode = 'P0002';
  end if;

  v_want    := v_n * v_tpl;
  v_granted := reserve_query_budget(p_org, v_want);
  if v_granted < v_tpl then
    raise exception 'monthly query budget exhausted' using errcode = 'P0003';
  end if;

  insert into search_jobs (org_id, status, templates, queries_granted, created_by,
                           min_rating, min_reviews, max_crawl, started_at)
  values (p_org, 'running', v_tpl, v_granted, p_created_by,
          setting_int(p_org,'min_rating',43)::numeric / 10,
          setting_int(p_org,'min_reviews',25),
          setting_int(p_org,'max_crawl',120), now())
  returning * into v_job;

  -- Highest priority first, and only as many as the granted budget covers.
  insert into job_town_trades (job_id, town_trade_id)
  select v_job.id, tt.id
    from town_trades tt
   where tt.org_id = p_org and tt.status in ('pending','deferred')
   order by tt.priority desc, tt.id
   limit (v_granted / v_tpl);

  return v_job;
end $$;

-- Claim the next town-trade for a job. Returns zero rows when the job is
-- cancelled, out of budget, or done — which is the signal to stop.
create or replace function claim_next_town_trade(p_job uuid)
returns table (job_tt_id uuid, town_trade_id uuid, city text, state_code char(2),
               allowed_states char(2)[], trade_label text, templates text[],
               templates_already int)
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
      where x.job_id = p_job and x.status = 'pending'
      order by tt.priority desc, x.id
      for update of x skip locked
      limit 1)
  returning jtt.id, jtt.town_trade_id into v_row;

  if v_row.id is null then return; end if;

  update town_trades set status = 'searching' where id = v_row.town_trade_id;

  return query
  select v_row.id, v_row.town_trade_id, t.city, t.state_code, t.allowed_states,
         tr.label, tr.query_templates, tt.templates_used
    from town_trades tt
    join towns  t  on t.id  = tt.town_id
    join trades tr on tr.id = tt.trade_id
   where tt.id = v_row.town_trade_id;
end $$;

-- Fold a finished town-trade back into permanent state and job counters.
-- p_templates_run < 7 leaves the row 'deferred' for a later deepening pass.
create or replace function finish_town_trade(
  p_job uuid, p_job_tt uuid, p_templates_run int, p_queries int,
  p_places int, p_qualified int, p_error text default null
) returns void
language plpgsql as $$
declare v_tt uuid; v_prev int;
begin
  select town_trade_id into v_tt from job_town_trades where id = p_job_tt;

  update job_town_trades
     set status = case when p_error is null then 'done' else 'failed' end,
         templates_run = p_templates_run, queries_spent = p_queries,
         places_returned = p_places, qualified = p_qualified,
         error = p_error, finished_at = now()
   where id = p_job_tt;

  select templates_used into v_prev from town_trades where id = v_tt;

  update town_trades
     set status = case
           when p_error is not null then 'failed'
           when greatest(v_prev, p_templates_run) >= 7 then 'done'
           else 'deferred' end,
         templates_used   = greatest(v_prev, p_templates_run),
         queries_spent    = queries_spent + p_queries,
         qualified_found  = qualified_found + p_qualified,
         last_searched_at = now(),
         error            = p_error
   where id = v_tt;

  update search_jobs
     set queries_spent = queries_spent + p_queries,
         heartbeat_at  = now(),
         counts = counts || jsonb_build_object(
           'town_trades_done', (counts->>'town_trades_done')::int + 1,
           'places_returned',  (counts->>'places_returned')::int + p_places,
           'vendors_saved',    (counts->>'vendors_saved')::int + p_qualified)
   where id = p_job;
end $$;

-- Best-first, mirroring the CLI's sorted(key=(rating,reviews), reverse=True).
create or replace function claim_crawl_batch(p_job uuid, p_limit int default 12)
returns setof crawl_queue
language plpgsql as $$
begin
  return query
  update crawl_queue q
     set status = 'crawling', claimed_at = now(), attempts = q.attempts + 1
   where q.id in (
     select id from crawl_queue
      where job_id = p_job and status = 'pending'
      order by pri_rating desc nulls last, pri_reviews desc nulls last, created_at
      for update skip locked
      limit p_limit)
  returning q.*;
end $$;

create or replace function record_crawl_result(
  p_job uuid, p_queue_id uuid, p_status text,
  p_emails_new int default 0, p_mx_valid int default 0, p_error text default null
) returns search_jobs
language plpgsql as $$
declare j search_jobs;
begin
  update crawl_queue set status = p_status, error = p_error, claimed_at = null
   where id = p_queue_id;

  update search_jobs
     set sites_crawled   = sites_crawled + 1,
         emails_verified = emails_verified + p_mx_valid,
         heartbeat_at    = now(),
         counts = counts || jsonb_build_object(
           'sites_crawled',   (counts->>'sites_crawled')::int + 1,
           'emails_found',    (counts->>'emails_found')::int + p_emails_new,
           'emails_mx_valid', (counts->>'emails_mx_valid')::int + p_mx_valid)
   where id = p_job
  returning * into j;
  return j;
end $$;

create or replace function finish_job(p_job uuid, p_error text default null)
returns search_jobs
language plpgsql as $$
declare j search_jobs; v_unspent int;
begin
  select greatest(0, queries_granted - queries_spent) into v_unspent
    from search_jobs where id = p_job;

  update search_jobs
     set status = case when p_error is not null then 'failed'
                       when cancel_requested then 'cancelled'
                       else 'complete' end,
         error = p_error, finished_at = now()
   where id = p_job
  returning * into j;

  -- Give unspent budget back to the month. Without this a cancelled job
  -- silently burns the free allowance it never used.
  if v_unspent > 0 then perform release_query_budget(j.org_id, v_unspent); end if;

  update town_trades tt set status = 'pending'
    from job_town_trades x
   where x.job_id = p_job and x.town_trade_id = tt.id
     and x.status in ('pending','searching') and tt.status = 'searching';

  return j;
end $$;

create or replace function cancel_job(p_job uuid) returns search_jobs
language plpgsql security definer set search_path = public, pg_temp as $$
declare j search_jobs;
begin
  update search_jobs
     set cancel_requested = true,
         status = case when status = 'pending' then 'cancelled' else status end
   where id = p_job and org_id = current_org_id() and status in ('pending','running')
  returning * into j;
  if not found then
    raise exception 'job not found or not cancellable' using errcode = '42501';
  end if;
  return j;
end $$;

-- A worker that dies mid-batch leaves rows claimed forever.
create or replace function reap_stale_claims(p_job uuid, p_older interval default '5 minutes')
returns integer
language sql as $$
  with r as (
    update crawl_queue set status = 'pending', claimed_at = null
     where job_id = p_job and status = 'crawling' and claimed_at < now() - p_older
    returning 1)
  select count(*)::int from r
$$;

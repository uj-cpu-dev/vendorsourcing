-- ============================================================================
-- 012  start_sweep_job must reserve for PAGES as well as templates
--
-- Caught by test/sweep.test.mjs "3 pages triples the calls".
--
-- 007 reserved n_town_trades * templates. But every Places result PAGE is a
-- separately billed call, so the real cost is
--     town_trades * templates * max_pages
-- With max_pages = 3 a job needed three times what it reserved.
--
-- The sweep respects the granted number, so the failure mode was under-spend,
-- not over-spend — jobs quietly stopped a third of the way through and looked
-- like they had run out of work. Wrong either way, and it would have made the
-- Day 4 templates-vs-pages measurement meaningless, because the paginated arm
-- would silently have covered a third as many town-trades.
-- ============================================================================

drop function if exists start_sweep_job(uuid, uuid, int, int);

create or replace function start_sweep_job(
  p_org uuid,
  p_created_by uuid default null,
  p_templates int default null,
  p_max_town_trades int default 10000,
  p_max_pages int default null
) returns search_jobs
language plpgsql as $$
declare
  v_tpl int; v_pages int; v_per int;
  v_want int; v_granted int; v_job search_jobs; v_n int;
begin
  v_tpl   := coalesce(p_templates, setting_int(p_org, 'templates_per_pass', 2));
  v_pages := coalesce(p_max_pages, setting_int(p_org, 'max_pages', 1));
  if v_pages < 1 then v_pages := 1; end if;
  if v_pages > 3 then v_pages := 3; end if;

  -- The unit of spend. Everything below is in Places calls, not town-trades.
  v_per := v_tpl * v_pages;

  select count(*)::int into v_n from town_trades
   where org_id = p_org and status in ('pending','deferred');
  v_n := least(v_n, p_max_town_trades);
  if v_n = 0 then
    raise exception 'no pending town-trades' using errcode = 'P0002';
  end if;

  v_want    := v_n * v_per;
  v_granted := reserve_query_budget(p_org, v_want);

  -- Not enough left for even one complete town-trade: reserving a partial one
  -- would spend real money on a half-searched town, which is worse than
  -- waiting for the 1st.
  if v_granted < v_per then
    if v_granted > 0 then perform release_query_budget(p_org, v_granted); end if;
    raise exception 'monthly query budget exhausted' using errcode = 'P0003';
  end if;

  -- Round down to whole town-trades and hand the remainder back, so the
  -- ledger never shows budget reserved against work that cannot happen.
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
   where tt.org_id = p_org and tt.status in ('pending','deferred')
   order by tt.priority desc, tt.id
   limit (v_granted / v_per);

  return v_job;
end $$;

-- `authenticated` is a Supabase role and does not exist here — the self-hosted
-- schema uses `app`, which is never granted this function in the first place.
-- Revoking from PUBLIC is what actually matters: only the owner (the worker)
-- may reserve budget.
revoke all on function start_sweep_job(uuid, uuid, int, int, int) from public;

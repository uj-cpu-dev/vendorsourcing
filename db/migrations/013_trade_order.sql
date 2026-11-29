-- ============================================================================
-- 013  Trades need an order, not just towns
--
-- Caught while verifying load-population.sh. Once towns were ranked by
-- population the queue correctly picked Fargo — but within Fargo all 20
-- town-trades share one priority, so the tiebreak was `tt.id`, a random uuid.
-- The first eight claimed were window replacement, mold remediation, septic
-- service, tree service and house cleaning.
--
-- Those are real trades but they are RARE: a town has ten plumbers and maybe
-- one mold-remediation firm. Sweeping them first means:
--   * a pilot measures yield on the thinnest trades and reads pessimistic
--   * in production you get pool services in 20 towns instead of plumbers
--     in 100, which is the opposite of useful
--
-- sort_order is separate from `active` on purpose: this changes what runs
-- FIRST, not what runs at all. Everything still gets swept eventually.
-- ============================================================================

alter table trades add column sort_order integer not null default 50;

-- The six from the original brief — the trades a property actually needs
-- most often — then the extended set roughly by how common the trade is.
update trades set sort_order = v.n from (values
  ('plumber',10),('electrician',11),('hvac',12),('roofer',13),
  ('handyman',14),('landscaper',15),
  ('painter',20),('house cleaning',21),('flooring contractor',22),
  ('appliance repair',23),('garage door repair',24),('pest control',25),
  ('tree service',26),('gutter installation',27),('window replacement',28),
  ('fence',29),('concrete driveway',30),
  ('foundation repair',40),('septic service',41),('well water treatment',42),
  ('mold remediation',43),('pool service',44)
) as v(label,n) where trades.label = v.label;

create index trades_sort_idx on trades (sort_order, label);

-- ---------------------------------------------------------------- ordering
-- Both places that pick work now order by town priority, THEN trade order.
-- Explicit join rather than folding the rank into priority arithmetic: the
-- ordering stays readable, and priority keeps meaning exactly one thing.

create or replace function start_sweep_job(
  p_org uuid, p_created_by uuid default null, p_templates int default null,
  p_max_town_trades int default 10000, p_max_pages int default null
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

  select count(*)::int into v_n from town_trades
   where org_id = p_org and status in ('pending','deferred');
  v_n := least(v_n, p_max_town_trades);
  if v_n = 0 then raise exception 'no pending town-trades' using errcode = 'P0002'; end if;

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
   order by tt.priority desc, tr.sort_order, tt.id
   limit (v_granted / v_per);

  return v_job;
end $$;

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
       join trades tr      on tr.id = tt.trade_id
      where x.job_id = p_job and x.status = 'pending'
      order by tt.priority desc, tr.sort_order, x.id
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

revoke all on function start_sweep_job(uuid, uuid, int, int, int) from public;
revoke all on function claim_next_town_trade(uuid) from public;

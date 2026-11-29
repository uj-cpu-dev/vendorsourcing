-- ============================================================================
-- 003  Trades, blocklist, the work queue, the budget ledger
-- ============================================================================

create table trades (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid references organisations(id) on delete cascade,  -- NULL = global seed
  label           text not null,
  query_templates text[] not null,
  active          boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint trades_seven_templates check (cardinality(query_templates) = 7)
);
create unique index trades_global_label_uniq on trades(label) where org_id is null;
create unique index trades_org_label_uniq    on trades(org_id, label) where org_id is not null;
create trigger trades_touch before update on trades
  for each row execute function set_updated_at();

create table blocked_domains (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid references organisations(id) on delete cascade,
  domain     citext not null,
  reason     text,
  created_at timestamptz not null default now()
);
create unique index blocked_global_uniq on blocked_domains(domain) where org_id is null;
create unique index blocked_org_uniq    on blocked_domains(org_id, domain) where org_id is not null;

-- ---------------------------------------------------------------- the queue
-- (town x trade) is the atomic billable unit and the permanent roadmap.
-- Anything 'pending' is work not yet paid for. This table replaces the old
-- markets + job_towns fallback-ring model entirely.
create table town_trades (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references organisations(id) on delete cascade,
  town_id          uuid not null references towns(id)  on delete cascade,
  trade_id         uuid not null references trades(id) on delete cascade,
  status           text not null default 'pending'
                   check (status in ('pending','searching','done','deferred','skipped','failed')),
  -- How many of the 7 phrasings have run. A shallow 2-template pass leaves the
  -- row 'deferred' so a later deepening pass can run 3..7 and recover the ~15%
  -- a shallow pass misses. Nothing is lost by going wide first.
  templates_used   integer not null default 0,
  priority         bigint  not null default 0,   -- mirrors towns.priority
  queries_spent    integer not null default 0,
  qualified_found  integer not null default 0,
  emails_found     integer not null default 0,
  last_searched_at timestamptz,
  error            text,
  unique (town_id, trade_id)
);
create index town_trades_next_idx on town_trades (org_id, priority desc, id)
  where status in ('pending','deferred');
create index town_trades_town_idx on town_trades (town_id);

-- ----------------------------------------------------------- budget ledger
-- Google's free allowance is per calendar month and resets on the 1st, so
-- spend must be tracked per calendar month, not per job.
create table api_usage (
  org_id       uuid not null references organisations(id) on delete cascade,
  year_month   char(7) not null,
  queries_used integer not null default 0,
  updated_at   timestamptz not null default now(),
  primary key (org_id, year_month)
);

-- Atomically reserve budget. Returns how many queries were GRANTED, which may
-- be fewer than asked for, or zero. The worker must respect the return value:
-- this function is the only thing standing between a loop bug and an invoice.
create or replace function reserve_query_budget(
  p_org uuid, p_want integer, p_budget integer default null
) returns integer
language plpgsql as $$
declare v_used integer; v_grant integer; v_budget integer; v_ym char(7);
begin
  v_ym := to_char(now(), 'YYYY-MM');
  v_budget := coalesce(p_budget, setting_int(p_org, 'monthly_query_budget', 1000));

  insert into api_usage (org_id, year_month, queries_used)
  values (p_org, v_ym, 0)
  on conflict (org_id, year_month) do nothing;

  select queries_used into v_used
    from api_usage where org_id = p_org and year_month = v_ym for update;

  v_grant := greatest(0, least(p_want, v_budget - v_used));

  if v_grant > 0 then
    update api_usage set queries_used = queries_used + v_grant, updated_at = now()
     where org_id = p_org and year_month = v_ym;
  end if;

  return v_grant;
end $$;

-- Hand back budget that was reserved but not spent (a town that errored
-- before its queries ran). Never lets the counter go below zero.
create or replace function release_query_budget(p_org uuid, p_n integer)
returns void language sql as $$
  update api_usage set queries_used = greatest(0, queries_used - p_n), updated_at = now()
   where org_id = p_org and year_month = to_char(now(), 'YYYY-MM')
$$;

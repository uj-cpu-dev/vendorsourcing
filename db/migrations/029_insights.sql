-- ============================================================================
-- 029 — the two questions the dashboard charts answer.
--
--   "Is the money buying anything?"   -> sourcing_series
--   "What have we actually got?"      -> trade_mix
--
-- Both are read-only aggregates over data we already keep. Nothing new is
-- recorded; if these needed a new table to answer, the answer would be
-- unavailable for every month before today, which is the worst possible
-- property for a trend chart.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Spend against return, by month.
--
-- Three things make this less obvious than it looks:
--
-- 1. THE MONTH SPINE IS GENERATED, NOT SELECTED. `api_usage` only has a row
--    for months where something was spent. Joining from that table would
--    silently drop quiet months, and a line chart that omits its flat parts
--    misrepresents the trend as steeper than it was.
--
-- 2. "CONTACTABLE" IS DATED BY WHEN THE ADDRESS WAS FOUND, not when the
--    company was. A contractor found in July whose website we crawled in
--    August became contactable in August — that is when the work paid off,
--    and it is the crawl that the queries bought.
--
-- 3. IT COUNTS DISTINCT VENDORS, not addresses. Three addresses for one
--    company is one contractor you can write to, and the headline number on
--    Overview counts companies. Two charts of the same thing disagreeing is
--    how people stop trusting both.
-- ----------------------------------------------------------------------------
create or replace function sourcing_series(p_org uuid, p_months int default 6)
returns table (
  month text,
  queries int,
  vendors_found int,
  contactable int
)
language sql stable as $$
  with spine as (
    select to_char(d, 'YYYY-MM') as ym,
           date_trunc('month', d) as m_start,
           date_trunc('month', d) + interval '1 month' as m_end
      from generate_series(
        date_trunc('month', now()) - make_interval(months => greatest(1, p_months) - 1),
        date_trunc('month', now()),
        interval '1 month') d
  )
  select
    s.ym,
    coalesce((select u.queries_used from api_usage u
               where u.org_id = p_org and u.year_month = s.ym), 0)::int,
    (select count(*)::int from vendors v
      where v.org_id = p_org
        and v.created_at >= s.m_start and v.created_at < s.m_end)::int,
    (select count(distinct ve.vendor_id)::int
       from vendor_emails ve
       join vendors v on v.id = ve.vendor_id
      where v.org_id = p_org
        and ve.mx_valid
        and ve.created_at >= s.m_start and ve.created_at < s.m_end)::int
  from spine s
  order by s.ym;
$$;

create or replace function api_sourcing_series(p_months int default 6)
returns table (month text, queries int, vendors_found int, contactable int)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from sourcing_series(api_org(), p_months)
$$;

-- ----------------------------------------------------------------------------
-- What we hold, by trade.
--
-- Deduped, so this counts companies rather than rows — the same rule as the
-- headline figure. `trade_key` comes back alongside the label because the
-- chart colours by key: the label is localised and a colour keyed on it would
-- change when someone switches country.
--
-- Trades with nothing found are excluded. A donut with fourteen zero-width
-- segments is a donut nobody can read; the interesting fact is which trades
-- you have, not which you do not.
-- ----------------------------------------------------------------------------
create or replace function trade_mix(p_org uuid)
returns table (
  trade_key text,
  label text,
  found int,
  contactable int
)
language sql stable as $$
  select
    coalesce(v.trade_key, 'unknown'),
    coalesce(v.trade_label, 'Unknown'),
    count(*)::int,
    count(*) filter (where v.best_email is not null)::int
  from vendors_deduped v
  where v.org_id = p_org
  group by 1, 2
  having count(*) > 0
  order by count(*) desc;
$$;

create or replace function api_trade_mix()
returns table (trade_key text, label text, found int, contactable int)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from trade_mix(api_org())
$$;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('api_sourcing_series','api_trade_mix')
  loop execute format('grant execute on function %s to app', r.sig); end loop;
end $$;

revoke all on function sourcing_series(uuid, int) from public;
revoke all on function trade_mix(uuid) from public;

-- ============================================================================
-- 016  coverage_by_state counted emails that nothing ever wrote
--
-- Found by looking at the live box, not by a test:
--
--   [{"state_code":"MN", ..., "emails":"0"},
--    {"state_code":"ND", ..., "emails":"0"}]
--
-- ...on a database holding 33 verified addresses. The view summed
-- town_trades.emails_found, and that column is declared in 003 and written by
-- nothing. record_crawl_result() increments counters on search_jobs only,
-- because crawling is per-VENDOR and happens in a separate pass from the
-- per-town-trade search — there is no natural moment to attribute an address
-- back to the town-trade that produced the vendor.
--
-- A counter maintained in one place and read in another is exactly the kind of
-- thing that silently reads zero forever. So this view now derives the number
-- from vendor_emails, which is the source of truth and cannot drift: if an
-- address exists, it is counted; if it is deleted, it stops being counted.
--
-- Slower than reading a counter, and that is fine — this view backs a coverage
-- screen someone opens a few times a day, not the vendor table.
-- ============================================================================

drop view if exists coverage_by_state;

create view coverage_by_state with (security_invoker = on) as
select
  t.org_id,
  t.state_code,
  count(distinct t.id)                                        as towns,
  count(distinct tt.id)                                       as town_trades,
  count(distinct tt.id) filter (
    where tt.status in ('done','deferred'))                   as searched,
  count(distinct v.id) filter (where v.qualified)             as vendors,
  -- Contactable companies: what actually determines outreach volume, since
  -- you write to a contractor once regardless of how many addresses they
  -- publish.
  count(distinct v.id) filter (where e.vendor_id is not null) as companies_with_email,
  -- Individual verified addresses, for reconciling against the crawler's own
  -- logs.
  count(distinct e.id)                                        as addresses,
  coalesce(sum(tt.queries_spent), 0)                          as queries_spent
from towns t
join town_trades tt on tt.town_id = t.id
left join vendors v on v.town_id = t.id and v.trade_id = tt.trade_id
left join vendor_emails e on e.vendor_id = v.id and e.mx_valid
group by t.org_id, t.state_code;

grant select on coverage_by_state to app;

-- The dead columns stay, but say so. Dropping them would be a wider change
-- than this fix warrants, and a comment is what the next person reads.
comment on column town_trades.emails_found is
  'NOT MAINTAINED. Crawling is per-vendor and runs in a separate pass, so
   nothing attributes an address back to a town-trade. Count from
   vendor_emails instead — see coverage_by_state.';
comment on column job_town_trades.emails_found is
  'NOT MAINTAINED. See town_trades.emails_found.';

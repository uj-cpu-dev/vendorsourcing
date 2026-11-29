-- ============================================================================
-- 017  coverage_by_state summed a column across a fanned-out join
--
-- 016 fixed the email counts by joining town_trades -> vendors -> vendor_emails
-- and counting DISTINCT ids. The counts were right. queries_spent was not:
--
--   before 016:  ND queries_spent = 38   (api_usage total = 48, matches)
--   after  016:  ND queries_spent = 338
--
-- The join produces one row per (town_trade x vendor x email), so sum() added
-- each town-trade's queries once for every vendor it found. count(distinct id)
-- is immune to that; sum() of a non-distinct column is not. Mixing the two in
-- one GROUP BY is the trap.
--
-- The fix is to aggregate at each grain separately and join the results, so
-- neither aggregate can ever see the other's duplicated rows. Slightly more
-- SQL, and no way to reintroduce the bug by adding another join later.
-- ============================================================================

drop view if exists coverage_by_state;

create view coverage_by_state with (security_invoker = on) as
with queue as (
  -- Grain: one row per town-trade. Safe to sum here and nowhere else.
  select t.org_id, t.state_code,
         count(distinct t.id)                                as towns,
         count(*)                                            as town_trades,
         count(*) filter (where tt.status in ('done','deferred')) as searched,
         coalesce(sum(tt.queries_spent), 0)                  as queries_spent
    from towns t
    join town_trades tt on tt.town_id = t.id
   group by t.org_id, t.state_code
), found as (
  -- Grain: one row per vendor-email. Only distinct counts leave this block.
  select v.org_id, t.state_code,
         count(distinct v.id) filter (where v.qualified)             as vendors,
         count(distinct v.id) filter (where e.vendor_id is not null) as companies_with_email,
         count(distinct e.id)                                        as addresses
    from vendors v
    join towns t on t.id = v.town_id
    left join vendor_emails e on e.vendor_id = v.id and e.mx_valid
   group by v.org_id, t.state_code
)
select q.org_id,
       q.state_code,
       q.towns,
       q.town_trades,
       q.searched,
       coalesce(f.vendors, 0)              as vendors,
       coalesce(f.companies_with_email, 0) as companies_with_email,
       coalesce(f.addresses, 0)            as addresses,
       q.queries_spent
  from queue q
  left join found f
    on f.org_id = q.org_id and f.state_code = q.state_code;

grant select on coverage_by_state to app;

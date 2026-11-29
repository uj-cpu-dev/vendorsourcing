-- ============================================================================
-- 008  Read models
-- security_invoker is load-bearing: without it these run as owner and bypass RLS.
-- ============================================================================

create view vendors_ranked with (security_invoker = on) as
select
  v.*,
  e.address    as best_email,
  e.source_url as best_email_source,
  e.rank_score as best_email_rank,
  e.mx_valid   as best_email_mx_valid,
  o.status     as outreach_status,
  o.date_contacted, o.bid_amount, o.notes,
  t.city  as town_city,
  t.state_code as town_state,
  tr.label as trade_label,
  -- Franchise de-dup computed at query time; rows are never deleted.
  -- Vendors with no domain are each their own group.
  row_number() over (
    partition by v.org_id, coalesce(v.domain::text, v.id::text)
    order by (e.address is not null) desc, e.mx_valid desc nulls last,
             e.rank_score desc nulls last, v.reviews desc nulls last,
             v.rating desc nulls last, v.created_at
  ) as domain_rank
from vendors v
left join lateral (
  select ve.address, ve.source_url, ve.rank_score, ve.mx_valid
    from vendor_emails ve
   where ve.vendor_id = v.id
     and ve.mx_valid is not false          -- the CLI drops no-MX outright
   -- rank_score first, mirroring the CLI: validate() preserves rank order and
   -- emails[0] wins. from_mailto is deliberately NOT a tiebreak.
   order by ve.mx_valid desc nulls last, ve.rank_score desc, ve.address
   limit 1) e on true
left join outreach o on o.vendor_id = v.id
left join towns    t on t.id = v.town_id
left join trades  tr on tr.id = v.trade_id;

create view vendors_deduped with (security_invoker = on) as
  select * from vendors_ranked where domain_rank = 1;

-- Powers the deliverable dashboard.
create view monthly_progress with (security_invoker = on) as
select
  v.org_id,
  to_char(ve.verified_at, 'YYYY-MM')            as year_month,
  count(distinct v.id) filter (where ve.mx_valid) as emails_verified,
  count(distinct v.id)                           as vendors_with_email
from vendors v
join vendor_emails ve on ve.vendor_id = v.id
group by v.org_id, to_char(ve.verified_at, 'YYYY-MM');

-- Coverage: how much of the queue is done, by state.
create view coverage_by_state with (security_invoker = on) as
select t.org_id, t.state_code,
       count(distinct t.id)                                     as towns,
       count(*)                                                 as town_trades,
       count(*) filter (where tt.status in ('done','deferred')) as searched,
       sum(tt.emails_found)                                     as emails,
       sum(tt.queries_spent)                                    as queries_spent
from towns t
join town_trades tt on tt.town_id = t.id
group by t.org_id, t.state_code;

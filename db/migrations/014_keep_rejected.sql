-- ============================================================================
-- 014  Keep every vendor Places returns; filter at query time
--
-- Until now a vendor failing min_rating/min_reviews was DISCARDED. So editing
-- those thresholds from the frontend had no retroactive effect: the town-trade
-- is already marked done, it will not be re-claimed, and re-searching costs
-- the Google queries again.
--
-- The Day 4 pilot saw 269 places and kept 83 — including 9 contractors with
-- 15-24 reviews, just under the floor. Lowering the bar should surface those
-- instantly and for free, not require re-buying the search.
--
-- Same reasoning the brief already applies to franchise de-duplication:
-- "deduplicate by domain at query time, not by deleting rows."
--
-- Cost: 3.2x the rows. ~130 MB for a full national harvest, on a volume at 1%.
-- Crawling is unaffected — only qualifying vendors are ever queued.
-- ============================================================================

alter table vendors
  add column qualified     boolean not null default true,
  add column reject_reason text;

-- Everything already stored passed the filter when it was stored.
comment on column vendors.qualified is
  'Did this vendor pass the thresholds at the last requalify()? The views
   filter on it. Rejected vendors are KEPT so the bar can be lowered later
   without re-paying Google.';

create index vendors_qualified_idx on vendors (org_id, qualified)
  where qualified;
-- Partial index on the rejects too: the "what would 15 reviews give me?"
-- question scans these, and they will outnumber the keepers 2:1.
create index vendors_rejected_idx on vendors (org_id, reviews desc, rating desc)
  where not qualified;

-- ---------------------------------------------------------------- requalify
-- Recompute `qualified` from the CURRENT settings. Called when a threshold
-- changes. One indexed UPDATE rather than a per-row function call in a view —
-- the vendor table is read constantly and written rarely.
create or replace function requalify(p_org uuid)
returns table (now_qualified int, now_rejected int, unchanged int)
language plpgsql as $$
declare
  v_rating  numeric := setting_int(p_org, 'min_rating', 43)::numeric / 10;
  v_reviews int     := setting_int(p_org, 'min_reviews', 25);
begin
  return query
  with judged as (
    select v.id, v.qualified as was,
           case
             when v.name is null or v.name = '' then 'no name'
             when exists (select 1 from blocked_domains b
                           where (b.org_id is null or b.org_id = v.org_id)
                             and domain_matches(v.domain, b.domain))
                  then 'lead-gen directory'
             when v.state is not null
              and exists (select 1 from towns t where t.id = v.town_id
                           and cardinality(t.allowed_states) > 0
                           and not (v.state = any (t.allowed_states)))
                  then 'out of state'
             when coalesce(v.rating, 0) < v_rating then 'rating'
             when coalesce(v.reviews, 0) < v_reviews then 'reviews'
             else null
           end as reason
      from vendors v where v.org_id = p_org
  ), applied as (
    update vendors v
       set qualified = (j.reason is null), reject_reason = j.reason
      from judged j where v.id = j.id
    returning j.was, (j.reason is null) as is_now
  )
  select count(*) filter (where is_now and not was)::int,
         count(*) filter (where not is_now and was)::int,
         count(*) filter (where is_now = was)::int
    from applied;
end $$;

-- ------------------------------------------------------- retroactive crawl
-- The payoff. After lowering a threshold, queue the vendors that NOW qualify
-- but were never crawled — no Google spend, they were already paid for.
create or replace function requeue_newly_qualified(p_org uuid, p_job uuid default null)
returns integer
language plpgsql as $$
declare v_job uuid := p_job; v_n int;
begin
  if v_job is null then
    insert into search_jobs (org_id, status, kind, started_at, finished_at, queries_granted)
    values (p_org, 'complete', 'deepen', now(), now(), 0)
    returning id into v_job;
  end if;

  with candidates as (
    select v.id, v.domain, v.rating, v.reviews
      from vendors v
     where v.org_id = p_org
       and v.qualified
       and v.website is not null and v.website <> ''
       and not exists (select 1 from vendor_emails e where e.vendor_id = v.id)
       and not exists (select 1 from crawl_queue q where q.vendor_id = v.id
                        and q.status in ('pending','crawling','done'))
  ), ins as (
    insert into crawl_queue (job_id, vendor_id, host, pri_rating, pri_reviews)
    select v_job, c.id, coalesce(c.domain, ''), c.rating, c.reviews from candidates c
    on conflict (job_id, vendor_id) do nothing
    returning 1
  ) select count(*)::int into v_n from ins;

  return v_n;
end $$;

-- --------------------------------------------------------------------- views
-- vendors_ranked now filters on `qualified`, so every existing query behaves
-- exactly as before. The rejects are reachable through vendors_all.
drop view if exists vendors_deduped;
drop view if exists vendors_ranked;

create view vendors_all with (security_invoker = on) as
select
  v.*,
  e.address    as best_email,
  e.source_url as best_email_source,
  e.rank_score as best_email_rank,
  e.mx_valid   as best_email_mx_valid,
  e.kind       as best_email_kind,
  e.confidence as best_email_confidence,
  o.status     as outreach_status,
  o.date_contacted, o.bid_amount, o.notes,
  t.city as town_city, t.state_code as town_state,
  tr.label as trade_label,
  row_number() over (
    partition by v.org_id, coalesce(v.domain::text, v.id::text)
    order by (e.address is not null) desc, e.mx_valid desc nulls last,
             e.rank_score desc nulls last, v.reviews desc nulls last,
             v.rating desc nulls last, v.created_at
  ) as domain_rank
from vendors v
left join lateral (
  select ve.address, ve.source_url, ve.rank_score, ve.mx_valid, ve.kind, ve.confidence
    from vendor_emails ve
   where ve.vendor_id = v.id and ve.mx_valid is not false
   order by ve.mx_valid desc nulls last, ve.rank_score desc, ve.address
   limit 1) e on true
left join outreach o on o.vendor_id = v.id
left join towns    t on t.id = v.town_id
left join trades  tr on tr.id = v.trade_id;

create view vendors_ranked with (security_invoker = on) as
  select * from vendors_all where qualified;

create view vendors_deduped with (security_invoker = on) as
  select * from vendors_ranked where domain_rank = 1;

-- "What would a lower bar actually give me?" — answerable before spending.
create view threshold_preview with (security_invoker = on) as
select v.org_id,
       t.min_reviews,
       count(*) filter (where coalesce(v.reviews,0) >= t.min_reviews
                          and coalesce(v.rating,0)  >= 4.3)          as vendors_at_bar,
       count(*) filter (where coalesce(v.reviews,0) >= t.min_reviews
                          and coalesce(v.rating,0)  >= 4.3
                          and v.website is not null)                 as crawlable
  from vendors v
  cross join (values (0),(5),(10),(15),(20),(25),(30),(50)) as t(min_reviews)
 where v.reject_reason is distinct from 'lead-gen directory'
   and v.reject_reason is distinct from 'out of state'
 group by v.org_id, t.min_reviews;

grant select on vendors_all, vendors_ranked, vendors_deduped, threshold_preview to app;
revoke all on function requalify(uuid) from public;
revoke all on function requeue_newly_qualified(uuid, uuid) from public;

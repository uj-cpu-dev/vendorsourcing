-- The resolver tab's own cache. Deliberately NOT mx_cache.
--
-- mx_cache belongs to the crawler, and its lookup answers a different
-- question: src/worker/mx.ts treats a timeout, a SERVFAIL and a missing MX
-- all as "cannot deliver here". That is wrong on two counts -- a timeout is
-- a question about the lookup, and RFC 5321 delivers to the A record when
-- there is no MX -- but it is what the crawl has always done, and changing
-- it would change crawl behaviour and invalidate everything already cached.
--
-- So this table and src/worker/mxstrict.ts sit beside it with the stricter
-- rules, and the resolver tab is the answer we trust. Do not merge the two
-- without deciding what happens to the crawl.
--
--   verdict 'mx'    has an MX record
--   verdict 'a'     no MX, but an A record
--   verdict 'dead'  nothing at all, or a null MX (RFC 7505)
--   verdict null    not looked at yet, or looked at and got no answer
--
-- Null is the important one. A domain DNS did not answer for is left null
-- rather than written as dead, so it is tried again instead of remembered
-- wrongly. That is the whole difference between this and mx_cache.

create table if not exists mx_domain (
  domain      text primary key,
  verdict     text check (verdict in ('mx', 'a', 'dead')),
  detail      text,
  checked_at  timestamptz,
  queued_at   timestamptz not null default now(),
  attempts    integer not null default 0
);

-- The worker's only query: what is still unanswered, fewest tries first,
-- oldest first. Partial on verdict is null, so the index stays small
-- however many millions of answered domains pile up behind it.
--
-- One index, not two: a domain that never answers must not be retried
-- forever ahead of fresh work, which is what attempts is for, and the
-- same index serves both halves of that query.
-- The 4 is MAX_ATTEMPTS in src/worker/mxqueue.ts. It is in the predicate
-- on purpose: with it, the worker's claim is a plain index scan that stops
-- after its limit. Without it the planner sorts every unanswered row on
-- every tick -- 144,000 of them in a test, for a batch of 2,000. If that
-- constant ever changes, change it here too or this index stops matching.
create index if not exists mx_domain_pending
  on mx_domain (queued_at)
  where verdict is null and attempts < 4;

-- No row-level security on this table on purpose: a domain's MX records are
-- public facts, identical for every tenant, and scoping them per org would
-- mean resolving the same domain once per customer.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'app') then
    execute 'grant select, insert, update on mx_domain to app';
  end if;
end $$;

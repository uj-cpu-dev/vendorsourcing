-- ============================================================================
-- 005  Jobs — RECONCILED
--
-- Supersedes the old search_jobs/job_towns model. There is no market_id and
-- no ordered fallback ring. A job is now: "drain N town-trades off the
-- priority queue, inside the granted query budget."
-- ============================================================================

create table search_jobs (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organisations(id) on delete cascade,

  status          text not null default 'pending'
                  check (status in ('pending','running','complete','failed','cancelled')),
  kind            text not null default 'sweep'
                  check (kind in ('sweep','deepen','single')),

  -- Thresholds frozen at submit time so later settings edits never
  -- retroactively change what a completed job meant.
  min_rating      numeric(2,1) not null default 4.3,
  min_reviews     integer      not null default 25,
  max_crawl       integer      not null default 120,
  templates       integer      not null default 2 check (templates between 1 and 7),
  emails_only     boolean      not null default false,
  no_crawl        boolean      not null default false,

  -- Budget actually granted by reserve_query_budget(). The job may never
  -- issue more Places calls than this.
  queries_granted integer not null default 0,
  queries_spent   integer not null default 0,

  counts          jsonb not null default jsonb_build_object(
                    'town_trades_done',0,'places_returned',0,'filtered_out',0,
                    'vendors_saved',0,'sites_crawled',0,'emails_found',0,
                    'emails_mx_valid',0),
  emails_verified  integer not null default 0,
  sites_crawled    integer not null default 0,
  cancel_requested boolean not null default false,

  error        text,
  created_by   uuid references users(id),
  created_at   timestamptz not null default now(),
  started_at   timestamptz,
  finished_at  timestamptz,
  heartbeat_at timestamptz
);
create index search_jobs_org_created_idx on search_jobs (org_id, created_at desc);
create index search_jobs_active_idx on search_jobs (status, heartbeat_at)
  where status in ('pending','running');

-- What a given run actually did. Replaces job_towns. town_trades holds
-- permanent state; this holds per-run history.
create table job_town_trades (
  id             uuid primary key default gen_random_uuid(),
  job_id         uuid not null references search_jobs(id) on delete cascade,
  town_trade_id  uuid not null references town_trades(id) on delete cascade,
  status         text not null default 'pending'
                 check (status in ('pending','searching','done','skipped','failed')),
  templates_run  integer not null default 0,
  queries_spent  integer not null default 0,
  places_returned integer not null default 0,
  qualified      integer not null default 0,
  emails_found   integer not null default 0,
  error          text,
  started_at     timestamptz,
  finished_at    timestamptz,
  unique (job_id, town_trade_id)
);
create index job_tt_next_idx on job_town_trades (job_id) where status = 'pending';

create table crawl_queue (
  id          uuid primary key default gen_random_uuid(),
  job_id      uuid not null references search_jobs(id) on delete cascade,
  vendor_id   uuid not null references vendors(id) on delete cascade,
  host        text not null default '',
  -- Denormalised so the claim query never joins. The CLI crawls best-first
  -- (rating desc, reviews desc) and that matters: the job stops the instant
  -- the target is met, so claim order decides who reaches the sheet.
  pri_rating  numeric(2,1),
  pri_reviews integer,
  status      text not null default 'pending'
              check (status in ('pending','crawling','done','failed','skipped')),
  attempts    integer not null default 0,
  claimed_at  timestamptz,
  error       text,
  created_at  timestamptz not null default now(),
  unique (job_id, vendor_id)
);
create index crawl_queue_claim_idx
  on crawl_queue (job_id, pri_rating desc nulls last, pri_reviews desc nulls last, created_at)
  where status = 'pending';

alter table vendors add constraint vendors_first_job_fk
  foreign key (first_seen_job_id) references search_jobs(id) on delete set null;
alter table vendors add constraint vendors_last_job_fk
  foreign key (last_seen_job_id) references search_jobs(id) on delete set null;

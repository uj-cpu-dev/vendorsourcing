-- ============================================================================
-- 034 — a queue of sites to read, that is not a list of contractors.
--
-- WHY A SEPARATE TABLE
--
-- crawl_queue holds vendor_ids, and its claim joins vendors. So putting a
-- site in it means first creating a contractor for it — and roughly half of
-- any harvested batch publishes no address at all. Those half become empty
-- rows that sit in the Contractors list forever.
--
-- Worse, the growth is not free. Every count on that page joins vendors under
-- row-level security, and those policies call current_org_id(), which is
-- SECURITY DEFINER and not leakproof — so the planner cannot push them below
-- the security barrier and the join is built before it is filtered. At 8,000
-- vendors that is milliseconds. A 38,000-row import took it to nine minutes,
-- which exhausted the connection pool and logged people out.
--
-- So: work in progress lives here. A vendor is created only when a crawl
-- actually finds an address. vendors then grows by results, never by
-- attempts, and no import can drag that join down again.
-- ============================================================================

create table if not exists osm_queue (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organisations(id) on delete cascade,

  -- From the harvest CSV. osm_id is the stable OpenStreetMap object id
  -- (n123 / w123 / r123 / a123) and is what makes a re-upload idempotent.
  osm_id      text not null,
  name        text,
  website     text not null,
  host        text not null,
  city        text,
  phone       text,
  country     text,

  --   waiting   uploaded, not released yet
  --   ready     released by the Run button; the worker may take it
  --   crawling  claimed by the worker
  --   done      visited, whatever the outcome
  --   failed    the visit itself errored
  status      text not null default 'waiting'
              check (status in ('waiting','ready','crawling','done','failed')),
  attempts    int  not null default 0,

  -- Outcome, kept here so the screen can show it without joining anywhere.
  found_email text,
  vendor_id   uuid references vendors(id) on delete set null,
  error       text,

  batch       int,
  uploaded_at timestamptz not null default now(),
  claimed_at  timestamptz,
  crawled_at  timestamptz,

  -- Re-uploading the same country updates rather than duplicating.
  unique (org_id, osm_id)
);

-- The claim query is `status = 'ready' and org_id = $1`, ordered oldest
-- first. Partial, because 'done' rows accumulate forever and are never
-- claimed — there is no point carrying them in the index the worker uses.
create index if not exists osm_queue_ready_idx
  on osm_queue (org_id, uploaded_at)
  where status = 'ready';

-- The screen's counts group by status within an org.
create index if not exists osm_queue_status_idx
  on osm_queue (org_id, status);

alter table osm_queue enable row level security;

-- One flat predicate, deliberately. crawl_queue's policy runs an EXISTS
-- against search_jobs for every row, which is a per-row subquery and part of
-- why the counts collapsed. A plain column comparison is index-usable.
create policy osm_queue_org on osm_queue
  using (org_id = current_org_id())
  with check (org_id = current_org_id());

-- The API uploads rows and releases batches. It never writes an outcome:
-- found_email and vendor_id are the worker's, same reasoning as the missing
-- INSERT grant on vendor_emails — a guessed address must not be able to
-- enter the system from a request.
grant select, insert, update, delete on osm_queue to app;

comment on table osm_queue is
  'Sites waiting to be read. Deliberately not vendors: a contractor is
   created only when a crawl finds an address, so this table can grow to
   hundreds of thousands of rows without touching any query on vendors.';

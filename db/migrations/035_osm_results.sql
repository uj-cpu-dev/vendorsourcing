-- 035_osm_results.sql
--
-- The queue keeps its own results.
--
-- 034 gave osm_queue a vendor_id, because the first design turned every
-- crawled site into a contractor. That mixed two things that are not the
-- same: contractors are what Google Places was paid for, and the queue is
-- what reading a website gave away free. Counting them together makes it
-- impossible to say what the API actually bought.
--
-- So the queue now ends where it ends. Nothing here writes to vendors or
-- vendor_emails, and the Queue tab reads only this table.
--
-- Safe to apply as-is: osm_queue is empty, nothing has been crawled, and
-- no vendor was ever created from it.

alter table osm_queue
  drop column if exists vendor_id;

alter table osm_queue
  -- found_email stays as the single best address, which is what the list
  -- and the CSV show. Everything else the page offered goes here rather
  -- than being thrown away — a site with three addresses often has the
  -- useful one second.
  add column if not exists emails      text[],
  add column if not exists confidence  text,
  add column if not exists source_url  text;

-- The results list is "what did we find, most recent first", so that is the
-- index. Partial, because the rows without an address are the majority and
-- are never in this view.
create index if not exists osm_queue_found_idx
  on osm_queue (org_id, crawled_at desc)
  where found_email is not null;

-- Searching the list by company or domain.
create index if not exists osm_queue_name_idx
  on osm_queue (org_id, lower(name));
create index if not exists osm_queue_host_idx
  on osm_queue (org_id, host);

-- Where a run's finished list lives, so it can be downloaded again long
-- after the source CSV is gone from whatever machine made it.
--
-- The bytes are in S3; this only records which key, how big, and how
-- many domains never answered. The last one replaces the "unfinished"
-- state, which could never clear: a domain that exhausts its retries
-- stays unresolved forever, so a run that required every domain to
-- answer would have sat open for good.

alter table mx_run add column if not exists s3_key         text;
alter table mx_run add column if not exists snapshot_bytes bigint;
alter table mx_run add column if not exists unresolved     integer;

-- History lists runs that have a downloadable file first in the common
-- case, and the column is read on every row of the list.
create index if not exists mx_run_has_snapshot
  on mx_run (started_at desc)
  where s3_key is not null;

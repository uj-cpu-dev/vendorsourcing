-- A record of files fed to the MX resolver, so you can see what you have
-- already done and not do it twice.
--
-- The verdicts themselves are NOT here. They live in mx_domain, keyed by
-- domain, shared by everyone and kept forever. This table is only the
-- note that someone put a file in on a given day and what came out. If
-- you dropped this table tomorrow you would lose the history and not one
-- answer.
--
-- Not scoped per org, for the same reason mx_domain is not: there is one
-- admin feeding it, and a filename is not a secret from them.

create table if not exists mx_run (
  id           bigserial primary key,
  filename     text        not null,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  addresses    integer     not null default 0,
  domains      integer     not null default 0,
  new_domains  integer     not null default 0,   -- not already answered at upload
  deliverable  integer,
  dead         integer
);

-- The list is always "most recent first, top 50", so the index matches it.
create index if not exists mx_run_recent on mx_run (started_at desc);

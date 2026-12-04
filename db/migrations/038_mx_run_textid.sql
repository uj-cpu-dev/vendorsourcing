-- 037 gave mx_run a bigserial id. bigserial quietly creates a sequence,
-- and a sequence is its own object with its own permissions: the app
-- role could insert into the table but had never been granted usage on
-- the sequence, so every insert died with
--
--     ERROR: permission denied for sequence mx_run_id_seq
--
-- while the select beside it succeeded and returned nothing. That is why
-- "Previously" sat empty with no error on screen.
--
-- mx_domain never tripped on this: its key is the domain text itself, so
-- there is no sequence to grant.
--
-- The fix is not to chase the grant — that means knowing the role name
-- and remembering it for every table added from here on. The id is now a
-- plain text key the browser generates. Nothing to grant, and the next
-- table cannot repeat this.
--
-- Dropping is safe precisely because the bug means not one row was ever
-- written. The guard makes sure of it: once the id column is text this
-- migration does nothing, so running it twice cannot throw away a
-- history that by then is real.

do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public'
       and table_name   = 'mx_run'
       and column_name  = 'id'
       and data_type   <> 'text'
  ) then
    drop table mx_run;
  end if;
end $$;

create table if not exists mx_run (
  id           text        primary key,   -- a uuid from the browser
  filename     text        not null,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  addresses    integer     not null default 0,
  domains      integer     not null default 0,
  new_domains  integer     not null default 0,
  deliverable  integer,
  dead         integer
);

-- dropping the table took the old index with it
create index if not exists mx_run_recent on mx_run (started_at desc);

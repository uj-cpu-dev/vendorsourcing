-- ============================================================================
-- 001  Tenancy, users, settings
--
-- Self-hosted Postgres. No auth schema, no auth.uid(), no pgcrypto:
-- gen_random_uuid() has been core since PG13.
--
-- The API sets `SET LOCAL app.user_id = '<uuid>'` at the start of every
-- transaction. Every RLS policy reads from that. On EC2 the browser never
-- holds a database connection, so RLS is defence-in-depth rather than the
-- security boundary — but it is cheap, and it catches a whole class of
-- API bug.
-- ============================================================================

create extension if not exists citext;

create or replace function set_updated_at() returns trigger
language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

create table organisations (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  created_at timestamptz not null default now()
);

create table users (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references organisations(id) on delete restrict,
  email         citext not null unique,
  password_hash text not null,                       -- argon2id
  full_name     text,
  role          text not null default 'rep' check (role in ('admin','rep')),
  -- Reps see only these states. Empty array + role='admin' means everything.
  state_codes   char(2)[] not null default '{}',
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index users_org_idx on users(org_id);
create trigger users_touch before update on users
  for each row execute function set_updated_at();

-- Who the current transaction is acting as. Returns NULL when unset, which
-- makes every RLS policy fail closed.
create or replace function app_user_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;

-- SECURITY DEFINER so it can read `users` without re-entering that table's
-- own RLS policy, which would recurse.
create or replace function current_org_id() returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select org_id from users where id = app_user_id()
$$;

create or replace function current_role_name() returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select role from users where id = app_user_id()
$$;

-- States the current user may see. Admins see everything (NULL = no filter).
create or replace function current_state_scope() returns char(2)[]
language sql stable security definer set search_path = public, pg_temp as $$
  select case when u.role = 'admin' or cardinality(u.state_codes) = 0
              then null else u.state_codes end
    from users u where u.id = app_user_id()
$$;

create table settings (
  org_id uuid not null references organisations(id) on delete cascade,
  key    text not null,
  value  jsonb not null,
  primary key (org_id, key)
);
comment on table settings is
 'monthly_query_budget  int   default 1000  (Google Enterprise free tier)
  templates_per_pass    int   default 2
  service_radius_miles  int   default 25
  monthly_email_target  int   default 1000
  min_rating            num   default 4.3
  min_reviews           int   default 25
  max_crawl             int   default 120';

create or replace function setting_int(p_org uuid, p_key text, p_default int)
returns int language sql stable as $$
  select coalesce((select (value #>> '{}')::int from settings
                    where org_id = p_org and key = p_key), p_default)
$$;

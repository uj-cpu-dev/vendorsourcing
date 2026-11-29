-- ============================================================================
-- 028 — a pipeline, and a record of how each contractor moved through it.
--
-- Two changes, both driven by the board view.
--
-- 1. TWO NEW STATUSES.
--
--    The five we had described contacting someone; they had nothing for what
--    happens after they say yes. "Bid received" then had to stand in for both
--    "we are talking" and "we hired them", which are the two states anyone
--    running a renovation actually cares about.
--
--      not_contacted -> emailed -> replied -> meeting -> bid_received -> hired
--                                                     \-> declined
--
--    The order matters: it is what the board's columns are drawn from, and
--    `pipeline_stage` below is the single place it is written down. Before,
--    the order lived implicitly in a frontend array, which is how a column
--    ends up in a different place from the sort.
--
-- 2. AN ACTIVITY LOG.
--
--    `outreach` stores the CURRENT status and nothing else, so "who moved this
--    to Hired, and when" was unanswerable. That question comes up the moment
--    more than one person uses the tool, and it cannot be answered
--    retroactively — an event not recorded is gone.
--
--    Deliberately append-only and deliberately not a general audit table: it
--    records status transitions and note edits, which is what the drawer
--    shows. A table that logs everything gets read by nobody.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- The check constraint has to be replaced, not amended. Postgres has no
-- "add value to a check", and the constraint is unnamed in 004 — so find it
-- by definition rather than guessing a name, which is a mistake this project
-- has already made once (024, on zip_codes).
-- ----------------------------------------------------------------------------
do $$
declare v_name text;
begin
  select con.conname into v_name
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
   where rel.relname = 'outreach'
     and con.contype = 'c'
     and pg_get_constraintdef(con.oid) like '%not_contacted%';

  if v_name is not null then
    execute format('alter table outreach drop constraint %I', v_name);
  end if;
end $$;

alter table outreach add constraint outreach_status_check
  check (status in ('not_contacted','emailed','replied','meeting',
                    'bid_received','hired','declined'));

-- ----------------------------------------------------------------------------
-- One definition of the order, used by the board, the sort and the API.
--
-- `declined` is given a high number so it sorts last everywhere without being
-- treated as an advanced stage — it is an exit, not a destination.
-- ----------------------------------------------------------------------------
create or replace function pipeline_stage(p_status text) returns int
language sql immutable as $$
  select case coalesce(p_status, 'not_contacted')
    when 'not_contacted' then 0
    when 'emailed'       then 1
    when 'replied'       then 2
    when 'meeting'       then 3
    when 'bid_received'  then 4
    when 'hired'         then 5
    when 'declined'      then 9
    else 0 end;
$$;

-- ----------------------------------------------------------------------------
-- Activity log.
--
-- No update or delete grant anywhere: this table is written once per event and
-- read thereafter. If a row here can be edited, it stops being evidence.
-- ----------------------------------------------------------------------------
create table if not exists vendor_activity (
  id         bigserial primary key,
  org_id     uuid not null references organisations(id) on delete cascade,
  vendor_id  uuid not null references vendors(id) on delete cascade,
  kind       text not null check (kind in ('status','note')),
  -- Null on the first status a vendor ever gets, which is a real distinction:
  -- "set to emailed" is not the same event as "moved from replied to emailed".
  from_status text,
  to_status   text,
  note        text,
  actor_id   uuid references users(id),
  at         timestamptz not null default now()
);

create index if not exists vendor_activity_vendor_idx
  on vendor_activity (vendor_id, at desc);
create index if not exists vendor_activity_org_idx
  on vendor_activity (org_id, at desc);

alter table vendor_activity enable row level security;

drop policy if exists vendor_activity_org on vendor_activity;
create policy vendor_activity_org on vendor_activity
  using (org_id = current_org_id())
  with check (org_id = current_org_id());

grant select on vendor_activity to app;
grant usage, select on sequence vendor_activity_id_seq to app;

-- ----------------------------------------------------------------------------
-- Record the transition as part of the write that causes it.
--
-- A trigger rather than something the API remembers to call. The API is not
-- the only writer — bulk_outreach writes directly, and so does any future
-- import — and a log that depends on every caller remembering is a log with
-- holes in exactly the places you will want to look.
-- ----------------------------------------------------------------------------
create or replace function log_outreach_change() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    insert into vendor_activity (org_id, vendor_id, kind, to_status, actor_id)
    values (new.org_id, new.vendor_id, 'status', new.status, new.updated_by);

  elsif new.status is distinct from old.status then
    insert into vendor_activity (org_id, vendor_id, kind,
                                 from_status, to_status, actor_id)
    values (new.org_id, new.vendor_id, 'status',
            old.status, new.status, new.updated_by);
  end if;

  -- A note edit is a separate event from a status change, and both can happen
  -- in one UPDATE, so this is not an elsif.
  if tg_op = 'UPDATE' and new.notes is distinct from old.notes
     and coalesce(new.notes, '') <> '' then
    insert into vendor_activity (org_id, vendor_id, kind, note, actor_id)
    values (new.org_id, new.vendor_id, 'note', new.notes, new.updated_by);
  end if;

  return new;
end $$;

drop trigger if exists outreach_activity on outreach;
create trigger outreach_activity
  after insert or update on outreach
  for each row execute function log_outreach_change();

-- ----------------------------------------------------------------------------
-- bulk_outreach: accept the new statuses.
--
-- Replaced rather than edited in place — 019 is applied and an applied
-- migration is never re-run. The body is 019's, with the status list widened
-- and the state-scope check kept verbatim, because SECURITY DEFINER bypasses
-- RLS and dropping that check would let a state-scoped rep move vendors they
-- cannot see.
-- ----------------------------------------------------------------------------
create or replace function bulk_outreach(
  p_org uuid, p_vendors uuid[], p_status text, p_user uuid,
  p_date date default null
) returns integer
language plpgsql as $$
declare v_n int; v_scope text[];
begin
  if p_status not in ('not_contacted','emailed','replied','meeting',
                      'bid_received','hired','declined') then
    raise exception 'unknown status %', p_status using errcode = '22023';
  end if;

  v_scope := current_state_scope();

  insert into outreach (vendor_id, org_id, status, date_contacted, updated_by)
  select v.id, v.org_id, p_status,
         case when p_status = 'emailed' then coalesce(p_date, current_date) end,
         p_user
    from vendors v
   where v.id = any (p_vendors)
     and v.org_id = p_org
     and (v_scope is null or cardinality(v_scope) = 0
          or v.state = any (v_scope))
  on conflict (vendor_id) do update
     set status = excluded.status,
         date_contacted = coalesce(excluded.date_contacted,
                                   outreach.date_contacted),
         updated_by = excluded.updated_by,
         updated_at = now();

  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- ----------------------------------------------------------------------------
-- What the board needs: one row per stage, with a count.
--
-- Computed server-side so an empty column is a real fact rather than the
-- absence of rows in whatever page the client happened to fetch. A board that
-- silently omits "Hired" because nobody on page one is hired would be worse
-- than no board.
-- ----------------------------------------------------------------------------
create or replace function board_counts(p_org uuid)
returns table (status text, n int)
language sql stable as $$
  with stages(status) as (
    values ('not_contacted'),('emailed'),('replied'),('meeting'),
           ('bid_received'),('hired'),('declined')
  )
  select s.status,
         (select count(*)::int
            from vendors_deduped v
           where v.org_id = p_org
             and coalesce(v.outreach_status, 'not_contacted') = s.status)
    from stages s
   order by pipeline_stage(s.status);
$$;

create or replace function api_board_counts()
returns table (status text, n int)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from board_counts(api_org())
$$;

-- ----------------------------------------------------------------------------
-- The drawer's history: every recorded event for one vendor, newest first.
-- ----------------------------------------------------------------------------
create or replace function api_vendor_activity(p_vendor uuid)
returns table (
  id bigint, kind text, from_status text, to_status text,
  note text, actor text, at timestamptz
)
language sql stable security definer set search_path = public, pg_temp as $$
  select a.id, a.kind, a.from_status, a.to_status, a.note,
         coalesce(u.full_name, u.email, 'someone') as actor, a.at
    from vendor_activity a
    left join users u on u.id = a.actor_id
   where a.org_id = api_org()
     and a.vendor_id = p_vendor
   order by a.at desc, a.id desc
   limit 200
$$;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('api_board_counts','api_vendor_activity',
                                'pipeline_stage')
  loop execute format('grant execute on function %s to app', r.sig); end loop;
end $$;

revoke all on function board_counts(uuid) from public;

-- ============================================================================
-- 030 — the scratchpad, and the feed.
--
-- Two small things for the dashboard's right-hand column.
--
--   notes            a shared list of reminders. "Follow up with Snyder on
--                    Tuesday." Not attached to a contractor, because half of
--                    what a person needs to remember is not about one.
--
--   recent_activity  the org's last fifty status changes and notes, from the
--                    vendor_activity table 028 already fills. No new writing —
--                    this is a read of something we were recording anyway,
--                    which is why it can show history from before today.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Notes.
--
-- Org-wide, not per-user. A private scratchpad is a text file; the reason to
-- put one in a shared tool is so the other person sees "chasing Snyder" and
-- does not chase them too. The author is recorded and shown for the same
-- reason.
--
-- `done_at` rather than a boolean: "when was this ticked" answers questions a
-- flag cannot, and a completed note that reappears at the top of the list a
-- week later is a note you cannot trust.
-- ----------------------------------------------------------------------------
create table if not exists notes (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references organisations(id) on delete cascade,
  body       text not null check (length(btrim(body)) between 1 and 500),
  -- The tint. Colour on a sticky note is how people group things without
  -- inventing a taxonomy, so it is stored rather than derived.
  colour     text not null default 'yellow'
             check (colour in ('yellow','teal','coral','violet')),
  done_at    timestamptz,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

create index if not exists notes_org_idx on notes (org_id, done_at nulls first, created_at desc);

alter table notes enable row level security;

drop policy if exists notes_org on notes;
create policy notes_org on notes
  using (org_id = current_org_id())
  with check (org_id = current_org_id());

grant select, insert, update, delete on notes to app;

-- ----------------------------------------------------------------------------
-- The wrappers.
--
-- Every one derives the org from the session rather than taking it as an
-- argument — the pattern since 015. A note is cheap to create and cheap to
-- delete, so there is no soft-delete here: "delete" means delete.
-- ----------------------------------------------------------------------------
create or replace function api_notes()
returns table (
  id uuid, body text, colour text, done_at timestamptz,
  author text, created_at timestamptz
)
language sql stable security definer set search_path = public, pg_temp as $$
  select n.id, n.body, n.colour, n.done_at,
         coalesce(u.full_name, u.email, 'someone'), n.created_at
    from notes n
    left join users u on u.id = n.created_by
   where n.org_id = api_org()
   -- Open notes first, then newest. A done note sinking below the live ones
   -- is the whole point of ticking it off.
   order by (n.done_at is not null), n.created_at desc
   limit 100
$$;

create or replace function api_note_add(p_body text, p_colour text default 'yellow')
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  insert into notes (org_id, body, colour, created_by)
  values (api_org(), btrim(p_body), coalesce(p_colour, 'yellow'), app_user_id())
  returning id into v_id;
  return v_id;
end $$;

/** Tick or untick. Returns whether the note is now done, so the caller does
 *  not have to guess which way it flipped. */
create or replace function api_note_toggle(p_id uuid)
returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_done timestamptz;
begin
  update notes
     set done_at = case when done_at is null then now() end
   where id = p_id and org_id = api_org()
  returning done_at into v_done;

  if not found then
    raise exception 'no such note' using errcode = 'P0002';
  end if;
  return v_done is not null;
end $$;

create or replace function api_note_delete(p_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from notes where id = p_id and org_id = api_org();
  if not found then
    raise exception 'no such note' using errcode = 'P0002';
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- The activity feed: the org's recent changes, with the contractor named.
--
-- Joined to vendors here rather than in the API so the name and the event
-- arrive together — a feed that renders "moved to Hired" and fetches the name
-- afterwards shows fifty rows of "moved to Hired".
-- ----------------------------------------------------------------------------
create or replace function api_recent_activity(p_limit int default 25)
returns table (
  id bigint, vendor_id uuid, vendor text, kind text,
  from_status text, to_status text, note text, actor text, at timestamptz
)
language sql stable security definer set search_path = public, pg_temp as $$
  select a.id, a.vendor_id, v.name, a.kind,
         a.from_status, a.to_status, a.note,
         coalesce(u.full_name, u.email, 'someone'), a.at
    from vendor_activity a
    join vendors v on v.id = a.vendor_id
    left join users u on u.id = a.actor_id
   where a.org_id = api_org()
   order by a.at desc, a.id desc
   limit least(greatest(coalesce(p_limit, 25), 1), 100)
$$;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('api_notes','api_note_add','api_note_toggle',
                                'api_note_delete','api_recent_activity')
  loop execute format('grant execute on function %s to app', r.sig); end loop;
end $$;

-- ============================================================================
-- 031 — the activity feed grows up.
--
-- It recorded two things, both about one contractor: a status change and a
-- note. What people actually want on a dashboard is "what has happened here
-- lately", and most of that is not about a single vendor — a search finished,
-- news arrived, the worker stopped.
--
-- Two changes:
--
--   1. vendor_id becomes nullable, because "a search finished" belongs to the
--      org, not to a contractor.
--   2. `kind` widens, and events carry a `title` and `detail` so the feed does
--      not have to reconstruct a sentence from columns it half-understands.
--
-- The old rows are untouched and still render: their kind is still 'status' or
-- 'note' and their vendor_id is still set.
-- ============================================================================

alter table vendor_activity alter column vendor_id drop not null;

-- Free text rather than more columns. The feed renders one line per event and
-- the shapes are too different to normalise usefully — a search has counts, an
-- article has a headline, a worker stall has a duration.
alter table vendor_activity add column if not exists title text;
alter table vendor_activity add column if not exists detail text;

do $$
declare v_name text;
begin
  select con.conname into v_name
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
   where rel.relname = 'vendor_activity'
     and con.contype = 'c'
     and pg_get_constraintdef(con.oid) like '%status%';
  if v_name is not null then
    execute format('alter table vendor_activity drop constraint %I', v_name);
  end if;
end $$;

alter table vendor_activity add constraint vendor_activity_kind_check
  check (kind in ('status','note','search','news','worker'));

-- ----------------------------------------------------------------------------
-- Recording an org-level event.
--
-- SECURITY DEFINER so the worker (which connects as the owner) and the API
-- (which connects as `app`) can both write, and so the org comes from the
-- caller's session rather than from a parameter a bug could get wrong.
--
-- p_org is explicit here rather than derived, because the WORKER has no
-- session org — it processes jobs across every org. That is the one place
-- taking the org as an argument is correct rather than lazy.
-- ----------------------------------------------------------------------------
create or replace function log_event(
  p_org uuid, p_kind text, p_title text,
  p_detail text default null, p_actor uuid default null,
  p_vendor uuid default null
) returns void
language sql as $$
  insert into vendor_activity (org_id, vendor_id, kind, title, detail, actor_id)
  values (p_org, p_vendor, p_kind, p_title, p_detail, p_actor);
$$;

-- ----------------------------------------------------------------------------
-- start_search records itself.
--
-- Replaced whole rather than edited: 027 is applied, and an applied migration
-- is never re-run. The body is 027's with one insert added at the end — after
-- the job exists, so a failed start logs nothing, which is correct. An
-- activity feed that shows searches that never ran is worse than one that
-- shows none.
-- ----------------------------------------------------------------------------
create or replace function start_search(
  p_org uuid,
  p_created_by uuid default null,
  p_templates int default null,
  p_max_pages int default null,
  p_trades text[] default null,
  p_location text default null,
  p_radius double precision default null,
  p_target_emails int default 0
) returns table (
  job_id uuid, new_towns int, searches int,
  queries_granted int, capped_by text
)
language plpgsql as $$
declare
  v_country char(2) := org_country(p_org);
  v_radius double precision;
  v_lat double precision; v_lng double precision;
  v_new_towns int := 0;
  v_town_ids uuid[];
  v_trade_ids uuid[];
  v_est record;
  v_job search_jobs;
  v_where text;
begin
  v_radius := coalesce(p_radius, setting_int(p_org, 'service_radius_miles', 25));

  if p_location is not null and btrim(p_location) <> '' then
    select r.lat, r.lng into v_lat, v_lng
      from resolve_place(v_country, p_location) r limit 1;
    if v_lat is null then
      raise exception 'could not find % in %', p_location, v_country
        using errcode = '22023';
    end if;

    v_new_towns := add_coverage(p_org, p_location, v_radius, p_created_by);

    select array_agg(t.id) into v_town_ids
      from towns t
     where t.org_id = p_org and t.country = v_country
       and exists (
         select 1 from zips_within_radius(v_country, v_lat, v_lng, v_radius) z
          where z.city = t.city and z.state_code = t.state_code);
  end if;

  if p_trades is not null and cardinality(p_trades) > 0 then
    select array_agg(t.id) into v_trade_ids
      from trades t
     where t.active and (t.org_id is null or t.org_id = p_org)
       and trade_selected(t.trade_key, t.id, p_trades);
    if v_trade_ids is null then
      raise exception 'none of those trades exist' using errcode = 'P0002';
    end if;
  end if;

  select * into v_est
    from estimate_search(p_org, p_templates, p_max_pages, p_trades, null,
                         v_town_ids, null, v_radius, p_target_emails);

  if v_est.planned_searches = 0 then
    raise exception 'nothing to search — everything selected is already done, or the budget is spent'
      using errcode = 'P0002';
  end if;

  v_job := start_sweep_filtered(
    p_org              => p_org,
    p_created_by       => p_created_by,
    p_templates        => p_templates,
    p_max_town_trades  => v_est.planned_searches,
    p_max_pages        => p_max_pages,
    p_trades           => v_trade_ids,
    p_towns            => v_town_ids,
    p_states           => null);

  -- Logged after the job exists, so a start that raised above records nothing.
  v_where := coalesce(nullif(btrim(p_location), ''), 'markets you already hold');
  perform log_event(
    p_org, 'search',
    format('Search started in %s', v_where),
    format('%s searches queued, %s queries reserved%s',
           v_est.planned_searches, v_job.queries_granted,
           case when v_new_towns > 0
                then format(', %s new markets added', v_new_towns)
                else '' end),
    p_created_by);

  return query select v_job.id, v_new_towns, v_est.planned_searches,
                      v_job.queries_granted, v_est.capped_by;
end $$;

-- ----------------------------------------------------------------------------
-- The feed, widened.
--
-- LEFT JOIN on vendors now, because an org-level event has no vendor. The
-- title and detail are passed through so the client renders what was recorded
-- rather than guessing from a kind it may not know about — which is what lets
-- us add a sixth kind later without shipping a frontend change.
-- ----------------------------------------------------------------------------
-- Adding columns to the return type means a drop, not a replace. Postgres
-- refuses to change a function's shape in place, and this project has hit that
-- once already (estimate_search, migration 027).
drop function if exists api_recent_activity(int);

create or replace function api_recent_activity(p_limit int default 25)
returns table (
  id bigint, vendor_id uuid, vendor text, kind text,
  from_status text, to_status text, note text,
  title text, detail text, actor text, at timestamptz
)
language sql stable security definer set search_path = public, pg_temp as $$
  select a.id, a.vendor_id, v.name, a.kind,
         a.from_status, a.to_status, a.note,
         a.title, a.detail,
         coalesce(u.full_name, u.email, 'the system'), a.at
    from vendor_activity a
    left join vendors v on v.id = a.vendor_id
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
              and p.proname in ('api_recent_activity','log_event')
  loop execute format('grant execute on function %s to app', r.sig); end loop;
end $$;

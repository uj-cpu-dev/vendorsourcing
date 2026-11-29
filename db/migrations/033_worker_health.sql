-- ============================================================================
-- 033 — tell "stopped" apart from "busy".
--
-- THE BUG
--
-- `worker_status.alive` was "beat_at within 30 seconds", and `beat()` is
-- called from the WORK LOOP — once before a sweep, once before a crawl drain,
-- once on settle. A crawl batch is up to 150 sites (MAX_CRAWL_PER_JOB), each
-- fetching up to six contact pages with a 15-second timeout. So a perfectly
-- healthy crawl goes minutes without beating, `alive` flips false, and the
-- dashboard shows a red "Helper stopped" banner over a worker that is doing
-- exactly what it was asked to do.
--
-- It is not an event-loop problem and the health endpoint is not in the worker
-- process — /api/worker lives in the API and reads this view, so it always
-- answers. The heartbeat was simply event-driven when it needed to be
-- time-driven.
--
-- THE FIX, AND WHY IT IS TWO MECHANISMS
--
-- "Is the process up" and "is the work progressing" are different questions
-- and must not share an answer:
--
--   * beat_at      — written on a timer every 10s, regardless of what the loop
--                    is doing. Answers "the process is up". 90s of silence
--                    means genuinely gone.
--   * progress_at  — the last time the loop actually MOVED. Never written by
--                    the timer for its own sake; the worker passes its real
--                    progress clock. Answers "work is happening".
--
-- A timer-driven beat alone would happily report health from inside a wedged
-- process. That is why systemd's watchdog (infra/systemd, migration-free) is
-- still gated on progress and not on this. Here the two are reported
-- separately so the UI can say "working" and "stuck" instead of collapsing
-- both into "stopped".
-- ============================================================================

alter table worker_heartbeat
  add column if not exists progress_at timestamptz;

update worker_heartbeat set progress_at = beat_at where progress_at is null;

-- ----------------------------------------------------------------------------
-- worker_beat, with the progress clock.
--
-- DROPPED, not replaced. `create or replace function` with an extra
-- defaulted parameter creates an OVERLOAD, and the six-argument call then
-- matches both — which is the exact "function ... is not unique" runtime
-- failure that 018/020 left behind and 027 had to clean up. Once is enough.
-- ----------------------------------------------------------------------------
drop function if exists worker_beat(text, uuid, text, text, int, text);

create or replace function worker_beat(
  p_state text, p_job uuid default null, p_note text default null,
  p_hostname text default null, p_pid int default null, p_version text default null,
  p_progress timestamptz default null
) returns void
language sql as $$
  insert into worker_heartbeat
    (id, hostname, pid, version, state, current_job, note, progress_at)
  values ('worker', p_hostname, p_pid, p_version, p_state, p_job, p_note,
          coalesce(p_progress, now()))
  on conflict (id) do update
     set beat_at = now(), state = excluded.state,
         current_job = excluded.current_job, note = excluded.note,
         hostname = coalesce(excluded.hostname, worker_heartbeat.hostname),
         pid = coalesce(excluded.pid, worker_heartbeat.pid),
         version = coalesce(excluded.version, worker_heartbeat.version),
         -- Never moves backwards. A timer beat that reports an old progress
         -- clock must not erase a newer one written by the work loop.
         progress_at = greatest(worker_heartbeat.progress_at, excluded.progress_at),
         started_at = case when worker_heartbeat.pid is distinct from excluded.pid
                           then now() else worker_heartbeat.started_at end
$$;

revoke all on function
  worker_beat(text, uuid, text, text, int, text, timestamptz) from public, app;

-- ----------------------------------------------------------------------------
-- The view the UI asks.
--
-- Dropped rather than replaced: `create or replace view` cannot add a column
-- in the middle or change one, only append. Being explicit is cheaper than
-- discovering which of those rules applies today.
--
-- 90 SECONDS, not 30. At a 10-second timer beat that is nine consecutive
-- misses — a real outage, not a long HTTP call. The old 30s was six missed
-- beats only if beats were regular, and they were not.
-- ----------------------------------------------------------------------------
drop view if exists worker_status;

create view worker_status with (security_invoker = on) as
select h.state,
       h.beat_at,
       h.started_at,
       h.progress_at,
       h.hostname,
       h.note,
       h.current_job,
       extract(epoch from (now() - h.beat_at))::int     as seconds_since_beat,
       extract(epoch from (now() - h.progress_at))::int as seconds_since_progress,
       extract(epoch from (now() - h.started_at))::int  as uptime_seconds,
       (now() - h.beat_at) < interval '90 seconds'      as alive,
       -- Up, but nothing has moved for five minutes. Amber, not red: the
       -- process is answering, so "restart it" is advice, not a diagnosis.
       -- Five minutes is longer than the slowest legitimate crawl batch
       -- observed (150 sites x 15s timeout, run concurrently).
       ((now() - h.beat_at) < interval '90 seconds'
        and (now() - h.progress_at) > interval '5 minutes') as stalled
  from worker_heartbeat h
 where h.id = 'worker';

grant select on worker_status to app;

comment on view worker_status is
  'Process liveness (beat_at) and work progress (progress_at) reported
   separately. alive=false means the process is gone; stalled=true means it is
   answering but has not moved. Conflating the two is what produced the false
   "Helper stopped" banner during long crawls — see migration 033.';

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public' and p.proname = 'worker_beat'
  loop execute format('revoke all on function %s from public, app', r.sig); end loop;
end $$;

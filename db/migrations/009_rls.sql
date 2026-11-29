-- ============================================================================
-- 009  Row Level Security
--
-- Defence in depth. On EC2 the browser never holds a database connection, so
-- the real boundary is the API's authorisation layer — but these policies
-- catch the class of API bug that forgets a WHERE org_id clause.
--
-- The app connects as role `app`. The migration/owner role bypasses RLS.
-- ============================================================================

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'app') then
    create role app login;
  end if;
end $$;

grant usage on schema public to app;
grant select, insert, update, delete on all tables in schema public to app;
grant execute on all functions in schema public to app;
alter default privileges in schema public
  grant select, insert, update, delete on tables to app;

alter table organisations  enable row level security;
alter table users          enable row level security;
alter table settings       enable row level security;
alter table towns          enable row level security;
alter table town_trades    enable row level security;
alter table trades         enable row level security;
alter table blocked_domains enable row level security;
alter table api_usage      enable row level security;
alter table properties     enable row level security;
alter table vendors        enable row level security;
alter table vendor_emails  enable row level security;
alter table outreach       enable row level security;
alter table search_jobs    enable row level security;
alter table job_town_trades enable row level security;
alter table crawl_queue    enable row level security;
alter table zip_codes      enable row level security;
alter table mx_cache       enable row level security;

create policy org_read on organisations for select to app
  using (id = current_org_id());

create policy users_read on users for select to app
  using (org_id = current_org_id());
create policy users_self_update on users for update to app
  using (id = app_user_id()) with check (id = app_user_id());

create policy settings_rw on settings for all to app
  using (org_id = current_org_id()) with check (org_id = current_org_id());

create policy towns_rw on towns for all to app
  using (org_id = current_org_id()) with check (org_id = current_org_id());
create policy town_trades_read on town_trades for select to app
  using (org_id = current_org_id());
create policy properties_rw on properties for all to app
  using (org_id = current_org_id()) with check (org_id = current_org_id());
create policy api_usage_read on api_usage for select to app
  using (org_id = current_org_id());

-- Reps are additionally scoped to their states. current_state_scope() returns
-- NULL for admins, and `x = any(NULL)` is NULL, so the coalesce is required.
create policy vendors_scoped on vendors for all to app
  using (org_id = current_org_id()
         and (current_state_scope() is null
              or state = any(current_state_scope())))
  with check (org_id = current_org_id());

create policy outreach_scoped on outreach for all to app
  using (org_id = current_org_id()
         and (current_state_scope() is null
              or exists (select 1 from vendors v
                          where v.id = outreach.vendor_id
                            and v.state = any(current_state_scope()))))
  with check (org_id = current_org_id());

-- No INSERT or UPDATE policy for vendor_emails, deliberately. Addresses are
-- written only by the worker (which connects as owner), always with a
-- source_url. A user may delete a bad address; nobody can invent one.
create policy vendor_emails_read on vendor_emails for select to app
  using (exists (select 1 from vendors v
                  where v.id = vendor_emails.vendor_id and v.org_id = current_org_id()));
create policy vendor_emails_delete on vendor_emails for delete to app
  using (exists (select 1 from vendors v
                  where v.id = vendor_emails.vendor_id and v.org_id = current_org_id()));

create policy jobs_read on search_jobs for select to app
  using (org_id = current_org_id());
create policy jobs_insert on search_jobs for insert to app
  with check (org_id = current_org_id() and status = 'pending');
create policy job_tt_read on job_town_trades for select to app
  using (exists (select 1 from search_jobs j
                  where j.id = job_town_trades.job_id and j.org_id = current_org_id()));
create policy crawl_read on crawl_queue for select to app
  using (exists (select 1 from search_jobs j
                  where j.id = crawl_queue.job_id and j.org_id = current_org_id()));

create policy trades_read on trades for select to app
  using (org_id is null or org_id = current_org_id());
create policy trades_write on trades for all to app
  using (org_id = current_org_id()) with check (org_id = current_org_id());
create policy blocked_read on blocked_domains for select to app
  using (org_id is null or org_id = current_org_id());
create policy blocked_write on blocked_domains for all to app
  using (org_id = current_org_id()) with check (org_id = current_org_id());

-- Reference data, no tenant content.
create policy zip_read on zip_codes for select to app using (true);
create policy mx_read  on mx_cache  for select to app using (true);

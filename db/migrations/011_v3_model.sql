-- ============================================================================
-- 011  find_vendors.py v3.0 model + auth support
--
-- v3 stops ranking-and-deleting and starts classifying-and-keeping. See
-- docs/PORTING_V3.md. Two bugs you had chosen to preserve are fixed upstream
-- and adopted here: suffix blocklist matching, and suffix own-domain matching.
-- ============================================================================

-- ---------------------------------------------------- email classification
-- kind:       named | role | free      (system addresses are never stored)
-- confidence: HIGH   named on own domain
--             MEDIUM role  on own domain
--             LOW    free provider, or anything off-domain
alter table vendor_emails
  add column kind       text check (kind in ('named','role','free')),
  add column confidence text check (confidence in ('HIGH','MEDIUM','LOW'));

-- rank_score survives as a derived sort key so vendors_ranked and its index
-- keep working. It is now computed FROM the classification, not instead of it.
create or replace function email_rank(p_kind text, p_confidence text)
returns integer language sql immutable as $$
  select case p_confidence when 'HIGH' then 100 when 'MEDIUM' then 90
                           when 'LOW' then case p_kind when 'named' then 50
                                                       when 'role' then 40
                                                       else 30 end
         else 0 end
$$;

-- --------------------------------------------------------- reference sets
-- All five are tables rather than worker constants so they can be tuned
-- without a deploy, exactly like blocked_domains. NULL org_id = global seed.
create table noise_domains (
  id uuid primary key default gen_random_uuid(),
  org_id uuid references organisations(id) on delete cascade,
  domain citext not null);
create unique index noise_domains_uniq on noise_domains (coalesce(org_id::text,''), domain);

create table disposable_domains (
  id uuid primary key default gen_random_uuid(),
  org_id uuid references organisations(id) on delete cascade,
  domain citext not null);
create unique index disposable_domains_uniq on disposable_domains (coalesce(org_id::text,''), domain);

create table free_email_domains (
  id uuid primary key default gen_random_uuid(),
  org_id uuid references organisations(id) on delete cascade,
  domain citext not null);
create unique index free_email_domains_uniq on free_email_domains (coalesce(org_id::text,''), domain);

create table undeliverable_prefixes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid references organisations(id) on delete cascade,
  prefix citext not null);
create unique index undeliverable_prefixes_uniq on undeliverable_prefixes (coalesce(org_id::text,''), prefix);

create table role_prefixes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid references organisations(id) on delete cascade,
  prefix citext not null);
create unique index role_prefixes_uniq on role_prefixes (coalesce(org_id::text,''), prefix);

-- v3 L620: suffix matching, not exact. `pro.angi.com` is now correctly blocked.
create or replace function domain_matches(p_domain citext, p_pattern citext)
returns boolean language sql immutable as $$
  select p_domain = p_pattern or p_domain like ('%.' || p_pattern)
$$;

-- ------------------------------------------------------------ job options
alter table search_jobs
  -- v3 defaults max_pages to 3. We default to 1 until the Day 9 pilot says
  -- otherwise: each page is a separately billed call, so 3 cuts monthly
  -- coverage from ~500 town-trades to ~166. One number to change afterwards.
  add column max_pages    integer not null default 1 check (max_pages between 1 and 3),
  add column strict_named boolean not null default false,
  add column allow_free   boolean not null default true,
  add column smtp_verify  boolean not null default false,
  -- v3's REJECTIONS counter, per job. Turns "the search underdelivered" into
  -- "412 dropped, 380 of them for no MX".
  add column rejections   jsonb   not null default '{}'::jsonb;

alter table town_trades add column pages_used integer not null default 0;

-- ============================================================================
-- Auth
-- ============================================================================

-- Login happens before we know who the user is, so app.user_id cannot be set
-- and RLS on `users` cannot help. Rather than granting the app role blanket
-- read on users, expose exactly the columns login needs.
create or replace function auth_lookup(p_email citext)
returns table (id uuid, org_id uuid, password_hash text, role text,
               state_codes char(2)[], active boolean, full_name text)
language sql stable security definer set search_path = public, pg_temp as $$
  select u.id, u.org_id, u.password_hash, u.role, u.state_codes, u.active, u.full_name
    from users u where u.email = p_email
$$;

-- Refresh tokens, stored hashed so a database leak cannot mint sessions.
create table sessions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users(id) on delete cascade,
  token_hash  text not null unique,
  user_agent  text,
  ip          inet,
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  created_at  timestamptz not null default now(),
  last_used_at timestamptz
);
create index sessions_user_idx on sessions (user_id) where revoked_at is null;
create index sessions_expiry_idx on sessions (expires_at) where revoked_at is null;

create or replace function session_touch(p_hash text)
returns table (user_id uuid) language sql security definer
set search_path = public, pg_temp as $$
  update sessions set last_used_at = now()
   where token_hash = p_hash and revoked_at is null and expires_at > now()
  returning sessions.user_id
$$;

alter table sessions enable row level security;
alter table noise_domains enable row level security;
alter table disposable_domains enable row level security;
alter table free_email_domains enable row level security;
alter table undeliverable_prefixes enable row level security;
alter table role_prefixes enable row level security;

create policy sessions_own on sessions for all to app
  using (user_id = app_user_id()) with check (user_id = app_user_id());

do $$ declare t text;
begin
  foreach t in array array['noise_domains','disposable_domains','free_email_domains',
                           'undeliverable_prefixes','role_prefixes'] loop
    execute format('create policy %I_read on %I for select to app
                    using (org_id is null or org_id = current_org_id())', t, t);
    execute format('create policy %I_write on %I for all to app
                    using (org_id = current_org_id())
                    with check (org_id = current_org_id())', t, t);
    execute format('grant select, insert, update, delete on %I to app', t);
  end loop;
end $$;

-- ------------------------------------------------- no guessed addresses (2/2)
-- 009 granted INSERT on every table to `app`, so until now the only thing
-- stopping a user hand-adding an email address was the ABSENCE of an RLS
-- INSERT policy. A test caught this: the failure came back as "violates
-- row-level security policy", not "permission denied".
--
-- That is one lock, not two. Anyone who later adds an INSERT policy, or runs
-- ALTER TABLE ... DISABLE ROW LEVEL SECURITY while debugging, silently opens
-- it. Revoking the grant makes it two independent locks, which is what the
-- rule deserves.
revoke insert, update on vendor_emails from app;

grant select, insert, update, delete on sessions to app;
grant execute on function auth_lookup(citext)   to app;
grant execute on function session_touch(text)   to app;
grant execute on function domain_matches(citext, citext) to app;
grant execute on function email_rank(text, text) to app;
-- generated from find_vendors.py v3.0 — do not hand-edit

insert into blocked_domains (org_id, domain, reason) values
  (null, 'angi.com', 'v3 blocklist'),
  (null, 'angieslist.com', 'v3 blocklist'),
  (null, 'bbb.org', 'v3 blocklist'),
  (null, 'bing.com', 'v3 blocklist'),
  (null, 'buildzoom.com', 'v3 blocklist'),
  (null, 'chamberofcommerce.com', 'v3 blocklist'),
  (null, 'craftjack.com', 'v3 blocklist'),
  (null, 'dexknows.com', 'v3 blocklist'),
  (null, 'duckduckgo.com', 'v3 blocklist'),
  (null, 'facebook.com', 'v3 blocklist'),
  (null, 'glassdoor.com', 'v3 blocklist'),
  (null, 'google.com', 'v3 blocklist'),
  (null, 'homeadvisor.com', 'v3 blocklist'),
  (null, 'homeadvisorpro.com', 'v3 blocklist'),
  (null, 'houzz.com', 'v3 blocklist'),
  (null, 'indeed.com', 'v3 blocklist'),
  (null, 'instagram.com', 'v3 blocklist'),
  (null, 'linkedin.com', 'v3 blocklist'),
  (null, 'manta.com', 'v3 blocklist'),
  (null, 'mapquest.com', 'v3 blocklist'),
  (null, 'networx.com', 'v3 blocklist'),
  (null, 'nextdoor.com', 'v3 blocklist'),
  (null, 'pinterest.com', 'v3 blocklist'),
  (null, 'porch.com', 'v3 blocklist'),
  (null, 'realtor.com', 'v3 blocklist'),
  (null, 'redfin.com', 'v3 blocklist'),
  (null, 'superpages.com', 'v3 blocklist'),
  (null, 'thumbtack.com', 'v3 blocklist'),
  (null, 'tiktok.com', 'v3 blocklist'),
  (null, 'trulia.com', 'v3 blocklist'),
  (null, 'twitter.com', 'v3 blocklist'),
  (null, 'vimeo.com', 'v3 blocklist'),
  (null, 'x.com', 'v3 blocklist'),
  (null, 'yahoo.com', 'v3 blocklist'),
  (null, 'yellowpages.com', 'v3 blocklist'),
  (null, 'yelp.com', 'v3 blocklist'),
  (null, 'youtube.com', 'v3 blocklist'),
  (null, 'zillow.com', 'v3 blocklist'),
  (null, 'ziprecruiter.com', 'v3 blocklist')
on conflict do nothing;

insert into noise_domains (org_id, domain) values
  (null, 'akamai.net'),
  (null, 'amazonaws.com'),
  (null, 'bootstrapcdn.com'),
  (null, 'cloudflare.com'),
  (null, 'cloudfront.net'),
  (null, 'constantcontact.com'),
  (null, 'domain.com'),
  (null, 'email.com'),
  (null, 'example.com'),
  (null, 'fastly.net'),
  (null, 'godaddy.com'),
  (null, 'googleapis.com'),
  (null, 'googleusercontent.com'),
  (null, 'gravatar.com'),
  (null, 'gstatic.com'),
  (null, 'jquery.com'),
  (null, 'localhost'),
  (null, 'mailchimp.com'),
  (null, 'mailgun.com'),
  (null, 'mandrill.com'),
  (null, 'pexels.com'),
  (null, 'sample.com'),
  (null, 'schema.org'),
  (null, 'sendgrid.net'),
  (null, 'sentry.io'),
  (null, 'shutterstock.com'),
  (null, 'squarespace.com'),
  (null, 'test.com'),
  (null, 'unsplash.com'),
  (null, 'w3.org'),
  (null, 'wixpress.com'),
  (null, 'yourdomain.com')
on conflict do nothing;

insert into disposable_domains (org_id, domain) values
  (null, '10minutemail.com'),
  (null, 'burnermail.io'),
  (null, 'dispostable.com'),
  (null, 'fakeinbox.com'),
  (null, 'getairmail.com'),
  (null, 'getnada.com'),
  (null, 'guerrillamail.com'),
  (null, 'inboxkitten.com'),
  (null, 'jetable.org'),
  (null, 'mail.gw'),
  (null, 'mail.tm'),
  (null, 'mailcatch.com'),
  (null, 'maildrop.cc'),
  (null, 'mailinator.com'),
  (null, 'mailnesia.com'),
  (null, 'mohmal.com'),
  (null, 'sharklasers.com'),
  (null, 'spam4.me'),
  (null, 'temp-mail.io'),
  (null, 'temp-mail.org'),
  (null, 'tempmail.com'),
  (null, 'throwawaymail.com'),
  (null, 'trashmail.com'),
  (null, 'yopmail.com')
on conflict do nothing;

insert into free_email_domains (org_id, domain) values
  (null, 'aol.com'),
  (null, 'att.net'),
  (null, 'bellsouth.net'),
  (null, 'comcast.net'),
  (null, 'cox.net'),
  (null, 'fastmail.com'),
  (null, 'gmail.com'),
  (null, 'gmx.com'),
  (null, 'gmx.net'),
  (null, 'hotmail.com'),
  (null, 'icloud.com'),
  (null, 'live.com'),
  (null, 'mac.com'),
  (null, 'me.com'),
  (null, 'msn.com'),
  (null, 'outlook.com'),
  (null, 'proton.me'),
  (null, 'protonmail.com'),
  (null, 'rocketmail.com'),
  (null, 'sbcglobal.net'),
  (null, 'verizon.net'),
  (null, 'yahoo.com'),
  (null, 'yandex.com'),
  (null, 'ymail.com'),
  (null, 'zoho.com')
on conflict do nothing;

insert into undeliverable_prefixes (org_id, prefix) values
  (null, 'abuse'),
  (null, 'bounce'),
  (null, 'bounces'),
  (null, 'do-not-reply'),
  (null, 'donotreply'),
  (null, 'hostmaster'),
  (null, 'listserv'),
  (null, 'mailer-daemon'),
  (null, 'mailerdaemon'),
  (null, 'no-reply'),
  (null, 'noreply'),
  (null, 'nreply'),
  (null, 'postmaster'),
  (null, 'root'),
  (null, 'unsubscribe')
on conflict do nothing;

insert into role_prefixes (org_id, prefix) values
  (null, 'accounting'),
  (null, 'accounts'),
  (null, 'admin'),
  (null, 'appointments'),
  (null, 'billing'),
  (null, 'booking'),
  (null, 'contact'),
  (null, 'customercare'),
  (null, 'customerservice'),
  (null, 'dispatch'),
  (null, 'email'),
  (null, 'enquiries'),
  (null, 'estimate'),
  (null, 'estimates'),
  (null, 'frontdesk'),
  (null, 'general'),
  (null, 'hello'),
  (null, 'help'),
  (null, 'info'),
  (null, 'inquiries'),
  (null, 'mail'),
  (null, 'main'),
  (null, 'office'),
  (null, 'operations'),
  (null, 'orders'),
  (null, 'quote'),
  (null, 'quotes'),
  (null, 'reception'),
  (null, 'sales'),
  (null, 'schedule'),
  (null, 'scheduling'),
  (null, 'service'),
  (null, 'services'),
  (null, 'shop'),
  (null, 'support'),
  (null, 'team')
on conflict do nothing;


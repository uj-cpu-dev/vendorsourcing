-- ============================================================================
-- 004  Properties, vendors, emails, outreach
-- ============================================================================

-- Your 24,000 homes. Drives town.property_count, which dominates priority.
create table properties (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references organisations(id) on delete cascade,
  address    text,
  city       text,
  state_code char(2),
  zip        char(5),
  town_id    uuid references towns(id) on delete set null,
  external_ref text,
  created_at timestamptz not null default now(),
  unique (org_id, external_ref)
);
create index properties_org_town_idx on properties (org_id, town_id);
create index properties_zip_idx      on properties (zip);

-- ------------------------------------------------------------------ vendors
-- Unique per (org, place_id), NOT globally: a global constraint would let the
-- first org to find a contractor lock everyone else out.
create table vendors (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null references organisations(id) on delete cascade,
  google_place_id   text not null,
  name              text not null,
  address           text,
  city              text,
  state             char(2),
  phone             text,
  website           text,
  domain            citext,
  rating            numeric(2,1),
  reviews           integer,
  found_in_town     text,
  town_id           uuid references towns(id) on delete set null,
  trade_id          uuid references trades(id) on delete set null,
  -- Machine-generated provenance, kept apart from the user-owned
  -- outreach.notes so a re-run can never clobber someone's typing.
  system_notes      text[] not null default '{}',
  first_seen_job_id uuid,
  last_seen_job_id  uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint vendors_org_place_uniq unique (org_id, google_place_id)
);
create index vendors_org_domain_idx on vendors (org_id, domain) where domain is not null;
create index vendors_org_town_idx   on vendors (org_id, town_id);
create index vendors_org_state_idx  on vendors (org_id, state);
create index vendors_org_rank_idx   on vendors (org_id, rating desc, reviews desc);
create trigger vendors_touch before update on vendors
  for each row execute function set_updated_at();

-- ------------------------------------------------------------ vendor_emails
-- Only addresses actually published on the vendor's own site. source_url is
-- NOT NULL and there is no INSERT policy for the app role — the rule against
-- guessed addresses is enforced by Postgres, not by convention.
--
-- rank_score = 100 - 50*own - 10*generic, a faithful encoding of the CLI's
-- (own, generic) ascending sort key:
--   100 named@own   90 role@own   50 named@off   40 role@off
-- Provenance (mailto vs page text) is recorded but MUST NOT affect ranking —
-- the CLI concatenates both sources before ranking.
create table vendor_emails (
  id          uuid primary key default gen_random_uuid(),
  vendor_id   uuid not null references vendors(id) on delete cascade,
  address     citext not null,
  source_url  text not null,
  rank_score  integer not null default 0,
  from_mailto boolean not null default false,
  mx_valid    boolean,
  verified_at timestamptz,
  created_at  timestamptz not null default now(),
  unique (vendor_id, address),
  constraint vendor_emails_shape check (address like '%@%.%')
);
create index vendor_emails_best_idx
  on vendor_emails (vendor_id, mx_valid desc nulls last, rank_score desc);

create table outreach (
  id             uuid primary key default gen_random_uuid(),
  vendor_id      uuid not null references vendors(id) on delete cascade,
  org_id         uuid not null references organisations(id) on delete cascade,
  status         text not null default 'not_contacted'
                 check (status in ('not_contacted','emailed','replied','bid_received','declined')),
  date_contacted date,
  bid_amount     numeric(12,2) check (bid_amount >= 0),
  notes          text,
  updated_by     uuid references users(id),
  updated_at     timestamptz not null default now(),
  unique (vendor_id)
);
create index outreach_org_status_idx on outreach (org_id, status);
create trigger outreach_touch before update on outreach
  for each row execute function set_updated_at();

-- DNS facts, no tenant data. Durable because workers share no memory.
create table mx_cache (
  domain     citext primary key,
  mx_valid   boolean not null,
  checked_at timestamptz not null default now()
);

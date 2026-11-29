-- ============================================================================
-- 002  Geography — static ZIP reference + dynamic towns
-- ============================================================================

-- ~41,000 rows, loaded once from GeoNames US.zip (CC BY 4.0).
-- No geocoding API: no cost, no rate limit, no second free-tier bucket.
create table zip_codes (
  zip        char(5) primary key,
  city       text not null,
  state_code char(2) not null,
  county     text,
  lat        double precision not null,
  lng        double precision not null,
  population integer
);
create index zip_codes_city_state_idx on zip_codes (lower(city), state_code);
create index zip_codes_latlng_idx     on zip_codes (lat, lng);
create index zip_codes_state_idx      on zip_codes (state_code);

-- Plain haversine. No PostGIS, no cube/earthdistance — the Docker image stays
-- the stock pinned postgres:16.x rather than a postgis variant.
create or replace function miles_between(
  lat1 double precision, lng1 double precision,
  lat2 double precision, lng2 double precision
) returns double precision
language sql immutable parallel safe as $$
  select 3958.8 * acos(least(1, greatest(-1,
      sin(radians(lat1)) * sin(radians(lat2))
    + cos(radians(lat1)) * cos(radians(lat2)) * cos(radians(lng2 - lng1)))))
$$;

-- Bounding box first so the index does the work, exact haversine second.
create or replace function zips_within_radius(
  p_lat double precision, p_lng double precision, p_miles double precision
) returns setof zip_codes
language sql stable parallel safe as $$
  select z.* from zip_codes z
  where z.lat between p_lat - (p_miles / 69.0) and p_lat + (p_miles / 69.0)
    and z.lng between p_lng - (p_miles / (69.0 * cos(radians(p_lat))))
                 and p_lng + (p_miles / (69.0 * cos(radians(p_lat))))
    and miles_between(p_lat, p_lng, z.lat, z.lng) <= p_miles
$$;

-- ------------------------------------------------------------------- towns
create table towns (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references organisations(id) on delete cascade,
  city           text not null,
  state_code     char(2) not null,

  -- Derived from every state inside the service radius, so border markets
  -- keep their cross-state contractors with no manual configuration:
  --   Moorhead MN  -> {MN,ND}  (Fargo is the real market)
  --   Texarkana TX -> {TX,AR}
  allowed_states char(2)[] not null,

  lat            double precision,
  lng            double precision,
  zip_count      integer not null default 0,
  population     integer,
  property_count integer not null default 0,
  priority       bigint  not null default 0,   -- bigint: see town_priority()
  source         text not null default 'manual'
                 check (source in ('zip','radius','state','csv','manual','property')),
  added_by       uuid references users(id),
  created_at     timestamptz not null default now(),
  unique (org_id, city, state_code)
);
create index towns_org_priority_idx on towns (org_id, priority desc);
create index towns_org_state_idx    on towns (org_id, state_code);

-- Priority ordering.
--
-- First attempt was `population + property_count * 500`, and a test caught it:
-- Fargo ND (pop 85,000, zero homes) outranked Texarkana TX (pop 56,000, FORTY
-- homes). A weighted sum always lets a big enough city with no homes outrank a
-- town you actually service, which is exactly backwards — the whole point of
-- the priority is that you search where your houses are.
--
-- So property_count is lexicographically dominant, not weighted: ANY town
-- with a home beats EVERY town without one, and population only breaks ties
-- among towns where you hold nothing.
--
-- bigint because 24,000 homes x 10^7 overflows int4.
create or replace function town_priority(p_population int, p_property_count int)
returns bigint language sql immutable as $$
  select coalesce(p_property_count, 0)::bigint * 10000000
       + least(coalesce(p_population, 0), 9999999)
$$;

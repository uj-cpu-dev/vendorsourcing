-- ============================================================================
-- 010  Seed — ported verbatim from find_vendors.py
-- ============================================================================

-- find_vendors.py :: build_queries(trade, city), L172.
-- ONE shared set of seven phrasings, {trade} substituted in. {city} carries
-- the state exactly as the CLI does ("Ashburn, VA"), so the worker composes
-- "<town>, <ST>" before substitution. There is deliberately no {state}
-- placeholder — adding one would change the strings Google sees.
--
-- KNOWN WART, for Day 9: templates 3 and 7 read awkwardly for multi-word
-- trades ("appliance repair repair service Burleson, TX"). Harmless with 6
-- single-word trades, visible with 20. Measure per-template recall before
-- deciding whether to fix or simply drop those phrasings.
insert into trades (org_id, label, query_templates)
select null, label, array[
  '{trade} in {city}',
  'residential {trade} near {city}',
  '{trade} contractor {city}',
  'emergency {trade} {city}',
  'local {trade} company {city}',
  'licensed {trade} {city}',
  '{trade} repair service {city}'
]
from (values
  -- the original six
  ('plumber'),('electrician'),('hvac'),('roofer'),('handyman'),('landscaper'),
  -- the fourteen a property consultancy actually calls
  ('painter'),('flooring contractor'),('pest control'),('appliance repair'),
  ('garage door repair'),('septic service'),('well water treatment'),
  ('tree service'),('gutter installation'),('window replacement'),
  ('foundation repair'),('mold remediation'),('house cleaning'),('pool service')
) as t(label);

-- find_vendors.py :: BLOCKED_DOMAINS, L74. All 17, and only these 17.
-- Matching is EXACT against the netloc with one leading "www." stripped, per
-- Vendor.domain. Deliberately not suffix matching: pro.angi.com passes the
-- CLI's filter, so it passes here. See PORTING.md A4.
--
-- Note what is NOT here: wixpress, godaddy and squarespace are EMAIL_NOISE
-- terms, not blocked domains. They reject a scraped ADDRESS without rejecting
-- the VENDOR. Promoting them here would silently drop every contractor
-- hosting on Squarespace.
insert into blocked_domains (org_id, domain, reason) values
(null,'angi.com','lead-gen directory'),
(null,'angieslist.com','lead-gen directory'),
(null,'homeadvisor.com','lead-gen directory'),
(null,'thumbtack.com','lead-gen directory'),
(null,'porch.com','lead-gen directory'),
(null,'networx.com','lead-gen directory'),
(null,'yelp.com','directory'),
(null,'bbb.org','directory'),
(null,'houzz.com','directory'),
(null,'facebook.com','social'),
(null,'instagram.com','social'),
(null,'linkedin.com','social'),
(null,'nextdoor.com','social directory'),
(null,'yellowpages.com','directory'),
(null,'mapquest.com','directory'),
(null,'bark.com','lead-gen directory'),
(null,'buildzoom.com','directory');

-- ------------------------------------------------- crawler constants (ref)
-- These live in the worker, not the database — regex and path logic, not
-- tunable policy. Recorded so the mapping to the CLI stays auditable.
--
-- CONTACT_PATHS (11, in order, "" = homepage):
--   "", contact, contact-us, contactus, about, about-us,
--   get-a-quote, request-service, quote, estimate, schedule
-- EMAIL_RE    [A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}
-- EMAIL_NOISE \.png \.jpe?g \.gif \.svg \.webp \.css \.js sentry\.io
--             wixpress godaddy squarespace example\. @2x @3x domain\.com
--             email\.com yourdomain sentry-next          (case-insensitive)
-- also dropped: len(addr) > 60, addr.count("@") != 1
-- normalise: strip whitespace, strip trailing .,;: then lowercase
-- ROLE_PREFIXES: info contact office sales service hello admin support
--                estimates scheduling dispatch
-- FIELD_MASK: places.id displayName formattedAddress nationalPhoneNumber
--             websiteUri rating userRatingCount businessStatus
-- pageSize 20 | 0.3s between queries | 1.0s between page fetches

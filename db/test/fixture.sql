-- Real coordinates for the markets that matter. The full 41k GeoNames load
-- happens on the box; this proves the logic.
insert into zip_codes (zip,city,state_code,lat,lng,population) values
-- Enumclaw ring (Seattle-Tacoma)
('98022','Enumclaw','WA',47.2018,-121.9915,12000),
('98010','Black Diamond','WA',47.3126,-122.0043,4500),
('98092','Auburn','WA',47.2857,-122.1615,40000),
('98038','Maple Valley','WA',47.3773,-122.0323,27000),
('98321','Buckley','WA',47.1632,-122.0270,5000),
-- Fargo-Moorhead: STATE LINE
('56560','Moorhead','MN',46.8657,-96.7420,44000),
('56529','Dilworth','MN',46.8763,-96.7017,4600),
('58102','Fargo','ND',46.8955,-96.8100,40000),
('58103','Fargo','ND',46.8500,-96.8200,45000),
('58078','West Fargo','ND',46.8620,-96.9003,38000),
('58072','Valley City','ND',46.9233,-98.0032,6500),   -- ~63mi, must be excluded
-- Texarkana: STATE LINE
('75501','Texarkana','TX',33.4418,-94.0877,36000),
('75503','Texarkana','TX',33.4900,-94.0500,20000),
('71854','Texarkana','AR',33.4360,-93.9900,30000),
('71852','Nashville','AR',33.9450,-93.8470,4500),      -- ~37mi, must be excluded
-- singletons
('76028','Burleson','TX',32.5300,-97.3200,48000),
('33040','Key West','FL',24.5646,-81.7799,25000);

insert into organisations (id,name) values
  ('11111111-1111-1111-1111-111111111111','Acme Property');
insert into users (id,org_id,email,password_hash,role,state_codes) values
  ('22222222-2222-2222-2222-222222222222','11111111-1111-1111-1111-111111111111',
   'admin@acme.test','x','admin','{}'),
  ('33333333-3333-3333-3333-333333333333','11111111-1111-1111-1111-111111111111',
   'tx-rep@acme.test','x','rep','{TX}');

-- Check owner access, same-marketplace isolation, another tenant and an absent actor.
BEGIN;
SELECT customer_id AS owner_id,tenant_id AS market_id FROM qa.slots WHERE cohort=2 \gset
INSERT INTO tenants(name,slug) VALUES ('Other tenant','other') RETURNING id AS outside_id \gset
INSERT INTO users(tenant_id,auth_uid,role,phone) VALUES (:'outside_id',gen_random_uuid(),'client','00000000113') RETURNING id AS foreign_id \gset
INSERT INTO users(tenant_id,auth_uid,role,phone) VALUES (:'market_id',gen_random_uuid(),'client','00000000114') RETURNING id AS peer_id \gset
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',json_build_object('tenant_id',:'market_id','role','client','sub',:'owner_id')::text,true);
DO $$ BEGIN
  IF (SELECT count(*) FROM bookings)<>3 THEN RAISE EXCEPTION 'Owner read failed'; END IF;
  IF has_table_privilege(current_user,'bookings','UPDATE') THEN RAISE EXCEPTION 'Direct update allowed'; END IF;
END $$;
SELECT set_config('request.jwt.claims',json_build_object('tenant_id',:'market_id','role','client','sub',:'peer_id')::text,true);
DO $$ BEGIN IF EXISTS (SELECT FROM bookings) THEN RAISE EXCEPTION 'Peer saw a private booking'; END IF; END $$;
SELECT set_config('request.jwt.claims',json_build_object('tenant_id',:'outside_id','role','client','sub',:'foreign_id')::text,true);
DO $$ BEGIN IF EXISTS (SELECT FROM bookings) THEN RAISE EXCEPTION 'Foreign tenant saw a booking'; END IF; END $$;
SELECT set_config('request.jwt.claims','{}',true);
DO $$ BEGIN IF EXISTS (SELECT FROM bookings) THEN RAISE EXCEPTION 'Actor missing'; END IF; END $$;
ROLLBACK;

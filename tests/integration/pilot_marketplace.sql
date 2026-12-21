-- Disposable database only. All synthetic invitations and records roll back.
BEGIN;
DO $$
DECLARE
  tenant uuid; other_tenant uuid; operator_id uuid; outsider uuid; actor users;
  customer uuid; first_slot uuid; reservation bookings; provider uuid; service uuid; verification uuid; result artisans;
  first_start timestamptz := ((now() AT TIME ZONE 'Africa/Lagos')::date + 3 + time '09:00') AT TIME ZONE 'Africa/Lagos';
  phone_number text := '+2340000000101';
BEGIN
  IF has_function_privilege('authenticated', 'accept_pilot_invite(uuid,text,text,text)', 'EXECUTE')
    OR has_table_privilege('anon', 'pilot_invitations', 'SELECT') THEN RAISE EXCEPTION 'private enrollment exposed'; END IF;
  INSERT INTO tenants(name,slug) VALUES ('Sandbox','qa-'||gen_random_uuid()) RETURNING id INTO tenant;
  INSERT INTO tenants(name,slug) VALUES ('Other sandbox','qa-'||gen_random_uuid()) RETURNING id INTO other_tenant;
  INSERT INTO users(tenant_id,auth_uid,phone,role) VALUES (tenant,gen_random_uuid(),'+2340000000102','tenant_admin') RETURNING id INTO operator_id;
  INSERT INTO users(tenant_id,auth_uid,phone,role) VALUES (other_tenant,gen_random_uuid(),'+2340000000103','tenant_admin') RETURNING id INTO outsider;
  SET LOCAL ROLE service_role;
  INSERT INTO pilot_invitations(tenant_id,phone,role,expires_at) VALUES (tenant,phone_number,'artisan',now()+interval '1 day');
  IF issue_pilot_otp(phone_number,'signup','test-digest') IS NULL THEN RAISE EXCEPTION 'challenge missing'; END IF;
  IF issue_pilot_otp(phone_number,'signup','duplicate') IS NOT NULL THEN RAISE EXCEPTION 'rate limit missing'; END IF;
  IF consume_pilot_otp(phone_number,'signup','not-valid') THEN RAISE EXCEPTION 'invalid code accepted'; END IF;
  IF NOT consume_pilot_otp(phone_number,'signup','test-digest') THEN RAISE EXCEPTION 'valid challenge denied'; END IF;
  IF consume_pilot_otp(phone_number,'signup','test-digest') THEN RAISE EXCEPTION 'challenge replay accepted'; END IF;
  INSERT INTO pilot_invitations(tenant_id,phone,role,expires_at) VALUES (tenant,'+2340000000123','client',now()+interval '1 day');
  actor := accept_pilot_invite(tenant,'+2340000000123','Sandbox Customer','client@example.invalid');
  customer := actor.id;
  IF NOT EXISTS (SELECT 1 FROM customer_profiles WHERE user_id=actor.id AND tenant_id=tenant) THEN RAISE EXCEPTION 'missing customer profile'; END IF;
  actor := accept_pilot_invite(tenant,phone_number,'Sandbox Provider','provider@example.invalid');
  IF actor.role<>'artisan' OR actor.tenant_id<>tenant THEN RAISE EXCEPTION 'wrong actor'; END IF;
  BEGIN
    PERFORM accept_pilot_invite(tenant,phone_number,'Duplicate','duplicate@example.invalid');
    RAISE EXCEPTION 'duplicate registration accepted';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'INVITATION_UNAVAILABLE' THEN RAISE; END IF; END;
  UPDATE artisans SET business_name='Test Shop',category='Hair',city='ikeja'
    WHERE tenant_id=tenant AND user_id=actor.id RETURNING id INTO provider;
  INSERT INTO services(tenant_id,artisan_id,name,price_cents,duration_minutes,status)
    VALUES (tenant,provider,'Cut',1000000,45,'published') RETURNING id INTO service;
  PERFORM set_artisan_availability(actor.id,provider,jsonb_build_array(jsonb_build_object(
    'starts_at',first_start,'ends_at',first_start+interval '2 hours','slot_interval_minutes',30,'buffer_minutes',15)));
  IF EXISTS(SELECT FROM list_marketplace_slots(tenant,provider,service)) THEN RAISE EXCEPTION 'premature publication'; END IF;
  INSERT INTO artisan_verifications(artisan_id,type) VALUES (provider,'phone') RETURNING id INTO verification;
  BEGIN
    PERFORM decide_provider_verification(outsider,provider,verification,true,NULL);
    RAISE EXCEPTION 'cross tenant acceptance';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'OPERATOR_REQUIRED' THEN RAISE; END IF; END;
  result := decide_provider_verification(operator_id,provider,verification,true,NULL);
  IF NOT EXISTS(SELECT FROM businesses WHERE id=result.business_id AND lifecycle_status='ACTIVE' AND payout_state='NOT_CONFIGURED') THEN RAISE EXCEPTION 'unsafe payout state'; END IF;
  PERFORM decide_provider_verification(operator_id,provider,verification,true,NULL);
  IF (SELECT count(*) FROM system_events WHERE dedup_key='provider.verified:'||verification) <> 1 THEN RAISE EXCEPTION 'publication replay'; END IF;
  IF NOT result.verified OR (SELECT count(*) FROM list_marketplace_slots(tenant,provider,service))<>3 THEN RAISE EXCEPTION 'bad slot inventory'; END IF;
  SELECT id INTO first_slot FROM list_marketplace_slots(tenant,provider,service) WHERE start_at=first_start AND price_kobo=1000000;
  IF first_slot IS NULL THEN RAISE EXCEPTION 'Missing advertised price'; END IF;
  reservation := pilot_hold(first_slot,service,provider,customer,tenant,gen_random_uuid(),1000000);
  IF reservation.status<>'held' OR reservation.deposit_amount_kobo<>300000 OR reservation.total_amount_kobo<>1000000
    THEN RAISE EXCEPTION 'Fresh enrollment could not reserve quoted slot'; END IF;
  IF (SELECT count(*) FROM list_marketplace_slots(tenant,provider,service))<>1 THEN RAISE EXCEPTION 'overlap shown'; END IF;
  IF EXISTS(SELECT FROM list_marketplace_slots(other_tenant,provider,service)) THEN RAISE EXCEPTION 'cross tenant disclosure'; END IF;
  PERFORM decide_provider_verification(operator_id,provider,verification,false,'Sandbox hold');
  IF EXISTS(SELECT FROM list_marketplace_slots(tenant,provider,service)) THEN RAISE EXCEPTION 'suspended inventory visible'; END IF;
END $$;
ROLLBACK;

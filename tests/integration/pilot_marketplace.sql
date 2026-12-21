-- Disposable database only. All synthetic invitations and records roll back.
BEGIN;
DO $$
DECLARE
  tenant uuid; other_tenant uuid; finance_admin uuid; operator_id uuid; outsider uuid; actor users;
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
  INSERT INTO users(tenant_id,auth_uid,phone,role) VALUES (tenant,gen_random_uuid(),'+2340000000104','super_admin') RETURNING id INTO finance_admin;
  SET LOCAL ROLE service_role;
  INSERT INTO pilot_invitations(tenant_id,phone,role,expires_at) VALUES (tenant,phone_number,'artisan',now()+interval '1 day');
  IF issue_pilot_otp(phone_number,'signup','test-digest') IS NULL THEN RAISE EXCEPTION 'challenge missing'; END IF;
  IF issue_pilot_otp(phone_number,'signup','duplicate') IS NOT NULL THEN RAISE EXCEPTION 'rate limit missing'; END IF;
  IF consume_pilot_otp(phone_number,'signup','not-valid') THEN RAISE EXCEPTION 'invalid code accepted'; END IF;
  IF NOT consume_pilot_otp(phone_number,'signup','test-digest') THEN RAISE EXCEPTION 'valid challenge denied'; END IF;
  IF consume_pilot_otp(phone_number,'signup','test-digest') THEN RAISE EXCEPTION 'challenge replay accepted'; END IF;
  INSERT INTO pilot_invitations(tenant_id,phone,role,expires_at) VALUES (tenant,'+2340000000123','client',now()+interval '1 day');
  IF issue_pilot_otp('+2340000000123','signup','client-digest') IS NULL THEN RAISE EXCEPTION 'customer challenge missing'; END IF;
  IF NOT consume_pilot_otp('+2340000000123','signup','client-digest') THEN RAISE EXCEPTION 'customer challenge denied'; END IF;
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
  INSERT INTO services(tenant_id,artisan_id,business_id,name,price_cents,duration_minutes,status)
    SELECT tenant,provider,a.business_id,'Cut',1000000,45,'published' FROM artisans a WHERE a.id=provider RETURNING id INTO service;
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
  -- Continue this exact reservation and these newly enrolled actors through to
  -- rebooking. The receipts below are explicitly synthetic, with no network I/O.
  DECLARE
    purpose_name text; next_state text; expected_amount bigint; charge payments; proof jsonb; receipt text;
    eligibility jsonb; payout settlements; work jsonb; follow_up bookings; next_slot uuid; feedback reviews;
    debits bigint; credits bigint; platform_fee bigint; provider_credits bigint;
  BEGIN
    IF NOT EXISTS(SELECT FROM quote_snapshots q WHERE q.id=reservation.quote_snapshot_id AND q.customer_id=customer
      AND q.currency='NGN' AND q.policy_version='ng-pilot-v1' AND q.customer_total=1000000
      AND q.amount_due_now=300000 AND q.amount_due_at_service=700000 AND q.provider_fee=100000
      AND q.provider_net_entitlement=900000) THEN RAISE EXCEPTION 'Quote mismatch'; END IF;
    FOREACH purpose_name IN ARRAY ARRAY['DEPOSIT','BALANCE','TIP'] LOOP
      expected_amount:=CASE purpose_name WHEN 'DEPOSIT' THEN 300000 WHEN 'BALANCE' THEN 700000 ELSE 50000 END;
      charge:=pilot_payment_intent(reservation.id,customer,purpose_name,'card',expected_amount,1000000,'kj-'||gen_random_uuid());
      IF charge.amount_cents<>expected_amount OR charge.tenant_id<>tenant OR charge.status<>'initialized'
        OR charge.quote_snapshot_id IS DISTINCT FROM reservation.quote_snapshot_id THEN RAISE EXCEPTION 'Unbound intent %',purpose_name; END IF;
      receipt:='fixture-'||charge.id;
      proof:=jsonb_build_object('domain','test','id',charge.id,'reference',charge.reference,'currency','NGN',
        'amount',expected_amount,'status','success');
      INSERT INTO provider_events(provider,provider_event_id,event_type,provider_reference,signature_valid,payload,status)
        VALUES('paystack',receipt,'test.fixture',charge.reference,true,proof,'VERIFIED');
      PERFORM process_verified_payment(charge.id,receipt,gen_random_uuid(),proof);
      SELECT * INTO STRICT reservation FROM bookings b WHERE b.id=reservation.id AND b.client_id=customer AND b.artisan_id=provider;
      IF purpose_name='DEPOSIT' THEN
        IF reservation.status<>'confirmed' OR reservation.booking_state<>'CONFIRMED' OR reservation.payment_state<>'PARTIALLY_PAID'
          OR reservation.hold_state<>'CONVERTED' OR reservation.fulfillment_state<>'SCHEDULED'
          OR NOT EXISTS(SELECT FROM booking_slots WHERE id=first_slot AND booking_id=reservation.id AND status='booked')
          THEN RAISE EXCEPTION 'Deposit failed to secure provider slot'; END IF;
        FOREACH next_state IN ARRAY ARRAY['PROVIDER_ACKNOWLEDGED','CUSTOMER_CHECKED_IN','IN_PROGRESS','COMPLETED'] LOOP
          reservation:=transition_booking_fulfillment(reservation.id,next_state,actor.id,'PROVIDER','JOURNEY',
            gen_random_uuid(),reservation.id||':'||next_state);
          IF reservation.fulfillment_state<>next_state THEN RAISE EXCEPTION 'Fulfillment failed %',next_state; END IF;
        END LOOP;
        IF (evaluate_booking_settlement(reservation.id)->>'eligible')::boolean IS DISTINCT FROM false
          THEN RAISE EXCEPTION 'Unpaid service balance released'; END IF;
      ELSIF reservation.payment_state<>'CONFIRMED' OR reservation.fulfillment_state<>'COMPLETED'
        OR reservation.reconciliation_state<>'MATCHED' THEN RAISE EXCEPTION 'Incomplete paid appointment'; END IF;
    END LOOP;
    SELECT sum(amount) FILTER(WHERE direction='DEBIT'),sum(amount) FILTER(WHERE direction='CREDIT'),
      sum(amount) FILTER(WHERE direction='CREDIT' AND entry_type='KAJOLA_FEE'),
      sum(amount) FILTER(WHERE direction='CREDIT' AND entry_type='PROVIDER_RECEIVABLE')
      INTO debits,credits,platform_fee,provider_credits FROM financial_ledger_entries WHERE booking_id=reservation.id;
    IF debits IS DISTINCT FROM 1050000 OR credits IS DISTINCT FROM 1050000 OR platform_fee IS DISTINCT FROM 100000
      OR provider_credits IS DISTINCT FROM 950000 THEN RAISE EXCEPTION 'Unbalanced charges or commission on tip'; END IF;
    IF NOT EXISTS(SELECT FROM provider_entitlements WHERE booking_id=reservation.id AND provider_id=provider
      AND provider_entitlement=900000) OR NOT EXISTS(SELECT FROM gratuities WHERE booking_id=reservation.id
      AND customer_id=customer AND payment_status='CONFIRMED' AND provider_entitlement=50000)
      THEN RAISE EXCEPTION 'Entitlement evidence missing'; END IF;

    -- Provider approval alone does not authorize a transfer.
    eligibility:=evaluate_booking_settlement(reservation.id);
    IF NOT (eligibility->'blockers' ? 'PROVIDER_NOT_ELIGIBLE') THEN RAISE EXCEPTION 'Recipient gate missing'; END IF;
    PERFORM pilot_operator(reservation.id,finance_admin,'APPROVE_SANDBOX_RECIPIENT','TEST','recipient',NULL,NULL,NULL,'RCP_journey');
    eligibility:=evaluate_booking_settlement(reservation.id);
    IF (eligibility->>'eligible')::boolean IS DISTINCT FROM true THEN RAISE EXCEPTION 'Ineligible provider %',eligibility; END IF;
    payout:=queue_booking_settlement(reservation.id,'settlement:'||reservation.id,gen_random_uuid());
    IF payout.amount<>950000 OR payout.provider_id<>provider THEN RAISE EXCEPTION 'Incorrect queued settlement'; END IF;
    work:=pilot_claim_finance(reservation.id,true,1000000,'RCP_journey');
    IF work->>'kind'<>'transfer' OR (work->>'dispatch')::boolean IS DISTINCT FROM true THEN RAISE EXCEPTION 'Missing transfer work'; END IF;
    payout:=finish_settlement_attempt(payout.id,(work->>'attempt')::integer,true,work->>'reference',NULL);
    IF payout.status<>'SETTLED' OR NOT EXISTS(SELECT FROM bookings WHERE id=reservation.id AND settlement_state='SETTLED')
      THEN RAISE EXCEPTION 'Synthetic transfer receipt not applied'; END IF;

    SELECT sum(amount) FILTER(WHERE direction='DEBIT'),sum(amount) FILTER(WHERE direction='CREDIT')
      INTO debits,credits FROM financial_ledger_entries WHERE booking_id=reservation.id;
    IF debits IS DISTINCT FROM 2000000 OR credits IS DISTINCT FROM 2000000
      THEN RAISE EXCEPTION 'Unbalanced journal after settlement'; END IF;

    feedback:=pilot_review(reservation.id,customer,5,'Synthetic appointment',ARRAY['professional']);
    IF feedback.artisan_id<>provider OR feedback.client_id<>customer OR feedback.rating<>5 THEN RAISE EXCEPTION 'Review linkage'; END IF;
    SELECT id INTO STRICT next_slot FROM list_marketplace_slots(tenant,feedback.artisan_id,reservation.service_id)
      WHERE start_at=first_start+interval '1 hour';
    follow_up:=pilot_hold(next_slot,reservation.service_id,feedback.artisan_id,customer,tenant,gen_random_uuid(),1000000);
    IF follow_up.status<>'held' OR follow_up.id=reservation.id OR follow_up.slot_id=first_slot
      OR follow_up.quote_snapshot_id=reservation.quote_snapshot_id OR follow_up.client_id<>customer
      OR follow_up.artisan_id<>provider OR follow_up.payment_state<>'INTENT_REQUIRED'
      OR EXISTS(SELECT FROM payments WHERE booking_id=follow_up.id)
      THEN RAISE EXCEPTION 'Repeat appointment did not start independently'; END IF;
    IF (SELECT count(*) FROM system_events WHERE tenant_id=tenant AND event_type='booking.held'
      AND entity_id IN (reservation.id,follow_up.id))<>2
      OR NOT EXISTS(SELECT FROM system_events WHERE event_type='booking.confirmed' AND entity_id=reservation.id)
      OR NOT EXISTS(SELECT FROM system_events WHERE event_type='booking.completed' AND entity_id=reservation.id)
      OR NOT EXISTS(SELECT FROM system_events WHERE event_type='settlement.settled' AND entity_id=payout.id)
      OR NOT EXISTS(SELECT FROM system_events WHERE event_type='review.submitted' AND entity_id=feedback.id)
      THEN RAISE EXCEPTION 'Commercial journey outbox incomplete'; END IF;
  END;
  PERFORM decide_provider_verification(operator_id,provider,verification,false,'Sandbox hold');
  IF EXISTS(SELECT FROM list_marketplace_slots(tenant,provider,service)) THEN RAISE EXCEPTION 'suspended inventory visible'; END IF;
END $$;
ROLLBACK;

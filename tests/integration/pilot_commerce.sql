-- Local PostgreSQL only. Synthetic receipts exercise the persistence boundary,
-- not Paystack. Every record, including deliberately failed paths, rolls back.
BEGIN;
DO $$
DECLARE
  tid uuid; cust uuid; worker uuid; operator_id uuid; provider uuid; svc uuid; win uuid;
  first_slot uuid; second_slot uuid; biz uuid; booking bookings; p payments; tip payments; transfer settlements;
  journal bigint; command operator_commands; refund_id uuid; stage text; claim jsonb; receipt text;
  request_id uuid:=gen_random_uuid(); proof jsonb; attempt integer;
BEGIN
  INSERT INTO tenants(name,slug) VALUES('Synthetic pilot','pilot-'||gen_random_uuid()) RETURNING id INTO tid;
  INSERT INTO users(tenant_id,auth_uid,role,phone) VALUES(tid,gen_random_uuid(),'client','00000000001') RETURNING id INTO cust;
  INSERT INTO users(tenant_id,auth_uid,role,phone) VALUES(tid,gen_random_uuid(),'artisan','00000000002') RETURNING id INTO worker;
  INSERT INTO users(tenant_id,auth_uid,role,phone) VALUES(tid,gen_random_uuid(),'super_admin','00000000003') RETURNING id INTO operator_id;
  INSERT INTO businesses(tenant_id,name,category,owner_user_id,lifecycle_status,payout_state)
    VALUES(tid,'Test business','Test',worker,'ACTIVE','NOT_CONFIGURED') RETURNING id INTO biz;
  INSERT INTO artisans(tenant_id,user_id,business_name,category,verified,is_active,onboarding_status,business_id)
    VALUES(tid,worker,'Test business','Test',true,true,'verified',biz) RETURNING id INTO provider;
  INSERT INTO services(tenant_id,artisan_id,name,duration_minutes,price_cents,status,is_active,business_id)
    VALUES(tid,provider,'Appointment',45,100001,'published',true,biz) RETURNING id INTO svc;
  INSERT INTO availability_windows(tenant_id,artisan_id,starts_at,ends_at,slot_interval_minutes)
    VALUES(tid,provider,now()+interval '1 day',now()+interval '2 days',60) RETURNING id INTO win;
  INSERT INTO booking_slots(tenant_id,artisan_id,service_id,window_id,start_at,end_at)
    VALUES(tid,provider,svc,win,now()+interval '25 hours',now()+interval '26 hours') RETURNING id INTO first_slot;
  INSERT INTO booking_slots(tenant_id,artisan_id,service_id,window_id,start_at,end_at)
    VALUES(tid,provider,svc,win,now()+interval '27 hours',now()+interval '28 hours') RETURNING id INTO second_slot;
  BEGIN
    PERFORM pilot_hold(first_slot,svc,provider,cust,tid,gen_random_uuid(),1);
    RAISE EXCEPTION 'STALE_PRICE_ACCEPTED';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'STALE_SERVICE' THEN RAISE; END IF; END;
  booking:=pilot_hold(first_slot,svc,provider,cust,tid,request_id,100001);
  BEGIN
    PERFORM pilot_payment_intent(booking.id,cust,'BALANCE','card',100001,200000,'premature');
    RAISE EXCEPTION 'PREMATURE_BALANCE';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'BALANCE_NOT_DUE' THEN RAISE; END IF; END;
  BEGIN
    PERFORM pilot_payment_intent(booking.id,cust,'DEPOSIT','card',1,200000,'underpayment');
    RAISE EXCEPTION 'WRONG_AMOUNT';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'INVALID_AMOUNT' THEN RAISE; END IF; END;
  IF (pilot_hold(first_slot,svc,provider,cust,tid,request_id,100001)).id<>booking.id OR booking.deposit_amount_kobo<>30001
    THEN RAISE EXCEPTION 'HOLD_POLICY'; END IF;
  BEGIN
    PERFORM pilot_hold(first_slot,svc,provider,cust,tid,gen_random_uuid(),100001);
    RAISE EXCEPTION 'DOUBLE_HOLD';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'SLOT_UNAVAILABLE' THEN RAISE; END IF; END;
  FOREACH stage IN ARRAY ARRAY['DEPOSIT','BALANCE','TIP'] LOOP
    IF stage='BALANCE' THEN
      booking:=pilot_reschedule(booking.id,cust,second_slot,gen_random_uuid());
      FOREACH receipt IN ARRAY ARRAY['PROVIDER_ACKNOWLEDGED','CUSTOMER_CHECKED_IN','IN_PROGRESS','COMPLETED'] LOOP
        booking:=transition_booking_fulfillment(booking.id,receipt,worker,'PROVIDER','TEST',gen_random_uuid(),booking.id||receipt);
      END LOOP;
      IF booking.payment_state<>'PARTIALLY_PAID' OR booking.settlement_state='ELIGIBLE' THEN RAISE EXCEPTION 'EARLY_SETTLEMENT'; END IF;
    END IF;
    p:=pilot_payment_intent(booking.id,cust,stage,'card',CASE WHEN stage='TIP' THEN 5000 ELSE NULL END,200000,'kj-'||gen_random_uuid());
    IF (pilot_payment_intent(booking.id,cust,stage,'card',CASE WHEN stage='TIP' THEN 5000 ELSE NULL END,200000,'kj-'||gen_random_uuid())).id<>p.id
      THEN RAISE EXCEPTION 'INTENT_REPLAY'; END IF;
    receipt:='test-'||p.id;
    proof:=jsonb_build_object('id',p.id,'reference',p.reference,'currency','NGN','status','success','domain','test','amount',p.amount_cents);
    INSERT INTO provider_events(provider,provider_event_id,event_type,provider_reference,signature_valid,payload,status)
      VALUES('paystack',receipt,'test.fixture',p.reference,true,proof,'VERIFIED');
    BEGIN
      UPDATE provider_events SET payload=proof||jsonb_build_object('amount',1) WHERE provider_event_id=receipt;
      PERFORM process_verified_payment(p.id,receipt,gen_random_uuid(),proof);
      RAISE EXCEPTION 'INVALID_RECEIPT';
    EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'PAYMENT_BINDING_MISMATCH' THEN RAISE; END IF; END;
    FOR attempt IN 1..3 LOOP PERFORM process_verified_payment(p.id,receipt,gen_random_uuid(),proof); END LOOP;
    IF stage='TIP' THEN tip:=p; END IF;
  END LOOP;
  PERFORM pilot_review(booking.id,cust,5,'Test',ARRAY['clean']);
  PERFORM pilot_review(booking.id,cust,5,'Test',ARRAY['clean']);
  IF (SELECT count(*) FROM reviews WHERE booking_id=booking.id)<>1 THEN RAISE EXCEPTION 'DUPLICATE_REVIEW'; END IF;
  PERFORM pilot_operator(booking.id,operator_id,'APPROVE_SANDBOX_RECIPIENT','TEST','enroll',NULL,NULL,NULL,'RCP_fixture');
  transfer:=queue_booking_settlement(booking.id,'settlement:'||booking.id,gen_random_uuid());
  IF transfer.amount<>95001 THEN RAISE EXCEPTION 'ENTITLEMENT_MISMATCH: %',transfer.amount; END IF;
  BEGIN
    PERFORM pilot_claim_finance(booking.id,false,200000,'RCP_fixture');
    RAISE EXCEPTION 'TRANSFER_GUARD_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'TRANSFER_DISABLED' THEN RAISE; END IF; END;
  BEGIN
    PERFORM pilot_claim_finance(booking.id,true,200000,'RCP_wrong');
    RAISE EXCEPTION 'RECIPIENT_BINDING_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'PAYOUT_BLOCKED' THEN RAISE; END IF; END;
  claim:=pilot_claim_finance(booking.id,true,200000,'RCP_fixture');
  IF (pilot_claim_finance(booking.id,true,200000,'RCP_fixture')->>'dispatch')::boolean IS NOT FALSE THEN RAISE EXCEPTION 'DUPLICATE_TRANSFER'; END IF;
  PERFORM finish_settlement_attempt(transfer.id,1,false,claim->>'reference','FAILED');
  PERFORM pilot_operator(booking.id,operator_id,'SAFE_RETRY','TEST','retry');
  claim:=pilot_claim_finance(booking.id,true,200000,'RCP_fixture');
  FOR attempt IN 1..3 LOOP PERFORM finish_settlement_attempt(transfer.id,2,true,claim->>'reference',NULL); END LOOP;
  FOR attempt IN 1..3 LOOP PERFORM pilot_reverse_transfer(transfer.id,claim->>'reference'); END LOOP;
  command:=pilot_operator(booking.id,operator_id,'APPROVED_REFUND','TEST','partial',tip.id,NULL,2500);
  refund_id:=(command.after_state->>'refund_id')::uuid;
  claim:=pilot_claim_finance(booking.id,true,200000,'RCP_fixture');
  IF (claim->>'amount')::bigint<>2500 OR claim->>'kind'<>'refund' THEN RAISE EXCEPTION 'REFUND_CLAIM'; END IF;
  UPDATE refunds SET provider_reference='test-'||refund_id WHERE id=refund_id;
  FOR attempt IN 1..3 LOOP PERFORM pilot_finish_refund(refund_id,'test-'||refund_id,'processed'); END LOOP;
  SELECT sum(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END) INTO journal FROM financial_ledger_entries WHERE booking_id=booking.id;
  IF journal IS DISTINCT FROM 0 OR (SELECT sum(amount) FROM financial_ledger_entries WHERE booking_id=booking.id AND direction='CREDIT'
    AND entry_type='KAJOLA_FEE')<>10000 THEN RAISE EXCEPTION 'UNBALANCED_LEDGER'; END IF;
  IF (SELECT count(*) FROM financial_ledger_entries WHERE booking_id=booking.id)<>16 THEN RAISE EXCEPTION 'DUPLICATE_POSTINGS'; END IF;
  booking:=pilot_hold(first_slot,svc,provider,cust,tid,gen_random_uuid(),100001);
  booking:=transition_booking_fulfillment(booking.id,'CANCELLED',cust,'CUSTOMER','TEST',gen_random_uuid(),booking.id||'cancel');
  IF NOT EXISTS(SELECT FROM booking_slots WHERE id=first_slot AND status='available') THEN RAISE EXCEPTION 'SLOT_NOT_RELEASED'; END IF;

  -- Verification after release cannot take another customer's reservation.
  booking:=pilot_hold(first_slot,svc,provider,cust,tid,gen_random_uuid(),100001);
  p:=pilot_payment_intent(booking.id,cust,'DEPOSIT','card',30001,200000,'kj-'||gen_random_uuid());
  UPDATE bookings SET held_until=now()-interval '1 minute' WHERE id=booking.id;
  PERFORM release_expired_slot_holds();
  receipt:='late-'||p.id;
  proof:=jsonb_build_object('id',p.id,'reference',p.reference,'currency','NGN','status','success','domain','test','amount',p.amount_cents);
  INSERT INTO provider_events(provider,provider_event_id,event_type,provider_reference,signature_valid,payload,status)
    VALUES('paystack',receipt,'test.fixture',p.reference,true,proof,'VERIFIED');
  PERFORM process_verified_payment(p.id,receipt,gen_random_uuid(),proof);
  IF NOT EXISTS(SELECT FROM bookings WHERE id=booking.id AND booking_state='REQUIRES_RECOVERY' AND settlement_state='HELD')
    THEN RAISE EXCEPTION 'LATE_PAYMENT_CONFIRMATION'; END IF;
  SELECT id::text INTO receipt FROM recovery_cases WHERE booking_id=booking.id;
  FOR attempt IN 1..3 LOOP PERFORM request_recovery_refund(receipt::uuid,cust,'refund:'||p.id); END LOOP;
  command:=pilot_operator(booking.id,operator_id,'APPROVED_REFUND','TEST','recover');
  refund_id:=(command.after_state->>'refund_id')::uuid;
  claim:=pilot_claim_finance(booking.id,false,200000,NULL);
  UPDATE refunds SET provider_reference='test-'||refund_id WHERE id=refund_id;
  PERFORM pilot_finish_refund(refund_id,'test-'||refund_id,'processed');
  IF NOT EXISTS(SELECT FROM bookings WHERE id=booking.id AND recovery_state='RESOLVED' AND payment_state='REFUNDED')
    OR (SELECT sum(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END) FROM financial_ledger_entries WHERE booking_id=booking.id)<>0
    THEN RAISE EXCEPTION 'RECOVERY_REFUND_FAILED'; END IF;
END $$;
ROLLBACK;

-- Local PostgreSQL only. Synthetic receipts exercise the persistence boundary,
-- not Paystack. Every record, including deliberately failed paths, rolls back.
BEGIN;
DO $$
DECLARE
  tid uuid; cust uuid; worker uuid; operator_id uuid; provider uuid; svc uuid; win uuid;
  first_slot uuid; second_slot uuid; biz uuid; booking bookings; p payments; tip payments; transfer settlements;
  journal bigint; command operator_commands; refund_id uuid; stage text; claim jsonb; receipt text;
  request_id uuid:=gen_random_uuid(); proof jsonb; attempt integer;
  failed_id uuid; foreign_tenant uuid; outsider uuid; interval_msg uuid; old_claim jsonb;
BEGIN
  INSERT INTO tenants(name,slug) VALUES('Synthetic pilot','pilot-'||gen_random_uuid()) RETURNING id INTO tid;
  INSERT INTO users(tenant_id,auth_uid,role,phone) VALUES(tid,gen_random_uuid(),'client','00000000001') RETURNING id INTO cust;
  INSERT INTO users(tenant_id,auth_uid,role,phone) VALUES(tid,gen_random_uuid(),'artisan','00000000002') RETURNING id INTO worker;
  INSERT INTO users(tenant_id,auth_uid,role,phone) VALUES(tid,gen_random_uuid(),'super_admin','00000000003') RETURNING id INTO operator_id;
  INSERT INTO tenants(name,slug) VALUES('Other pilot','other-'||gen_random_uuid()) RETURNING id INTO foreign_tenant;
  INSERT INTO users(tenant_id,auth_uid,role,phone)
    VALUES(foreign_tenant,gen_random_uuid(),'super_admin','00000000004') RETURNING id INTO outsider;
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
  BEGIN
    PERFORM pilot_operator(booking.id,outsider,'SETTLEMENT_HOLD','TEST','cross-tenant');
    RAISE EXCEPTION 'FOREIGN_OPERATOR_ACCEPTED';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'BOOKING_NOT_FOUND' THEN RAISE; END IF; END;
  BEGIN
    UPDATE quote_snapshots SET amount_due_now=1 WHERE id=booking.quote_snapshot_id;
    RAISE EXCEPTION 'QUOTE_REWRITTEN';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'IMMUTABLE_COMMERCE_SNAPSHOT' THEN RAISE; END IF; END;
  FOREACH stage IN ARRAY ARRAY['DEPOSIT','BALANCE','TIP'] LOOP
    IF stage='BALANCE' THEN
      INSERT INTO notifications(tenant_id,user_id,channel,title,body,payload,next_attempt_at,idempotency_key)
        VALUES(tid,cust,'in_app','Reminder','Original appointment',
          jsonb_build_object('booking_id',booking.id,'kind','reminder','starts_at',booking.starts_at),now(),'original-reminder')
        RETURNING id INTO interval_msg;
      booking:=pilot_reschedule(booking.id,cust,second_slot,gen_random_uuid());
      PERFORM dispatch_sandbox_notifications(10);
      IF NOT EXISTS(SELECT FROM notifications WHERE id=interval_msg AND status='FAILED' AND last_error='REMINDER_STALE'
        AND delivered_at IS NULL) THEN RAISE EXCEPTION 'STALE_REMINDER_NOT_SUPPRESSED'; END IF;
      BEGIN
        PERFORM transition_booking_fulfillment(booking.id,'COMPLETED',worker,'PROVIDER','TEST',gen_random_uuid(),'skip');
        RAISE EXCEPTION 'EARLY_FULFILLMENT';
      EXCEPTION WHEN raise_exception THEN IF SQLERRM NOT LIKE 'INVALID_FULFILLMENT_TRANSITION:%' THEN RAISE; END IF; END;
      FOREACH receipt IN ARRAY ARRAY['PROVIDER_ACKNOWLEDGED','CUSTOMER_CHECKED_IN','IN_PROGRESS','COMPLETED'] LOOP
        booking:=transition_booking_fulfillment(booking.id,receipt,worker,'PROVIDER','TEST',gen_random_uuid(),booking.id||receipt);
      END LOOP;
      IF booking.payment_state<>'PARTIALLY_PAID' OR booking.settlement_state='ELIGIBLE' THEN RAISE EXCEPTION 'EARLY_SETTLEMENT'; END IF;
    END IF;
    -- An authoritative failed attempt is replaceable, an ambiguous one is reused.
    IF stage IN ('DEPOSIT','BALANCE') THEN
      p:=pilot_payment_intent(booking.id,cust,stage,'bank_transfer',NULL,200000,'kj-'||gen_random_uuid());
      failed_id:=p.id;
      UPDATE payments SET status='failed',verification_state='FAILED' WHERE id=failed_id;
      IF NOT EXISTS(SELECT FROM system_events WHERE event_type='payment.failed' AND entity_id=failed_id)
        OR EXISTS(SELECT FROM financial_ledger_entries WHERE payment_id=failed_id)
        THEN RAISE EXCEPTION 'FAILED_INTENT_EFFECT'; END IF;
    END IF;
    p:=pilot_payment_intent(booking.id,cust,stage,'card',CASE WHEN stage='TIP' THEN 5000 ELSE NULL END,200000,'kj-'||gen_random_uuid());
    IF p.id=failed_id THEN RAISE EXCEPTION 'FAILED_INTENT_REUSED'; END IF;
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
    -- Browser verification and webhook use distinct receipts for the same provider ID.
    INSERT INTO provider_events(provider,provider_event_id,event_type,provider_reference,signature_valid,payload,status)
      VALUES('paystack','callback-'||receipt,'charge.success',p.reference,true,proof,'VERIFIED');
    PERFORM process_verified_payment(p.id,'callback-'||receipt,gen_random_uuid(),proof);
    IF NOT EXISTS(SELECT FROM provider_events WHERE provider_event_id='callback-'||receipt AND status='PROCESSED')
      THEN RAISE EXCEPTION 'DUPLICATE_CALLBACK_NOT_RESOLVED'; END IF;
    BEGIN
      INSERT INTO provider_events(provider,provider_event_id,event_type,provider_reference,signature_valid,payload,status)
        VALUES('paystack','other-'||receipt,'charge.success',p.reference,true,proof||jsonb_build_object('id','other'),'VERIFIED');
      PERFORM process_verified_payment(p.id,'other-'||receipt,gen_random_uuid(),proof);
      RAISE EXCEPTION 'DIFFERENT_PROVIDER_TRANSACTION_ACCEPTED';
    EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'TRANSACTION_BINDING_MISMATCH' THEN RAISE; END IF; END;
    IF stage='TIP' THEN tip:=p; END IF;
  END LOOP;
  PERFORM pilot_review(booking.id,cust,5,'Test',ARRAY['clean']);
  PERFORM pilot_review(booking.id,cust,5,'Test',ARRAY['clean']);
  IF (SELECT count(*) FROM reviews WHERE booking_id=booking.id)<>1 THEN RAISE EXCEPTION 'DUPLICATE_REVIEW'; END IF;
  PERFORM pilot_operator(booking.id,operator_id,'APPROVE_SANDBOX_RECIPIENT','TEST','enroll',NULL,NULL,NULL,'RCP_fixture');
  PERFORM pilot_operator(booking.id,operator_id,'SETTLEMENT_HOLD','TEST','supervised-hold');
  IF (evaluate_booking_settlement(booking.id)->>'eligible')::boolean IS DISTINCT FROM false
    THEN RAISE EXCEPTION 'OPERATOR_HOLD_DROPPED'; END IF;
  PERFORM pilot_operator(booking.id,operator_id,'RECONCILIATION_RESOLVE','TEST','supervised-release');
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
  old_claim:=claim;
  BEGIN
    PERFORM finish_settlement_attempt(transfer.id,1,true,'wrong',NULL);
    RAISE EXCEPTION 'UNBOUND_TRANSFER_ACCEPTED';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'SETTLEMENT_BINDING' THEN RAISE; END IF; END;
  PERFORM finish_settlement_attempt(transfer.id,1,false,claim->>'reference','FAILED');
  IF EXISTS(SELECT FROM financial_ledger_entries WHERE booking_id=booking.id AND entry_type='SETTLEMENT')
    THEN RAISE EXCEPTION 'POSTED_FAILED_TRANSFER'; END IF;
  PERFORM pilot_operator(booking.id,operator_id,'SAFE_RETRY','TEST','retry');
  claim:=pilot_claim_finance(booking.id,true,200000,'RCP_fixture');
  IF old_claim->>'reference'=claim->>'reference' THEN RAISE EXCEPTION 'FAILED_TRANSFER_REFERENCE_REUSED'; END IF;
  BEGIN
    PERFORM finish_settlement_attempt(transfer.id,1,true,old_claim->>'reference',NULL);
    RAISE EXCEPTION 'CONFLICTING_SETTLEMENT_SWALLOWED';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CONFLICTING_TRANSFER_RECEIPT' THEN RAISE; END IF; END;
  FOR attempt IN 1..3 LOOP PERFORM finish_settlement_attempt(transfer.id,2,true,claim->>'reference',NULL); END LOOP;
  BEGIN
    PERFORM pilot_operator(booking.id,operator_id,'APPROVED_REFUND','TEST','late-refund',tip.id,NULL,100);
    RAISE EXCEPTION 'REFUND_WITHOUT_COMPENSATION';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'REVERSE_TRANSFER_FIRST' THEN RAISE; END IF; END;
  FOR attempt IN 1..3 LOOP PERFORM pilot_reverse_transfer(transfer.id,claim->>'reference'); END LOOP;
  command:=pilot_operator(booking.id,operator_id,'APPROVED_REFUND','TEST','partial',tip.id,NULL,2500);
  refund_id:=(command.after_state->>'refund_id')::uuid;
  claim:=pilot_claim_finance(booking.id,true,200000,'RCP_fixture');
  IF (claim->>'amount')::bigint<>2500 OR claim->>'kind'<>'refund' THEN RAISE EXCEPTION 'REFUND_CLAIM'; END IF;
  UPDATE refunds SET provider_reference='test-'||refund_id WHERE id=refund_id;
  FOR attempt IN 1..3 LOOP PERFORM pilot_finish_refund(refund_id,'test-'||refund_id,'processed'); END LOOP;
  BEGIN
    PERFORM pilot_finish_refund(refund_id,'test-'||refund_id,'failed');
    RAISE EXCEPTION 'CONFLICTING_REFUND_SWALLOWED';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CONFLICTING_REFUND_RECEIPT' THEN RAISE; END IF; END;
  BEGIN
    PERFORM pilot_operator(booking.id,operator_id,'APPROVED_REFUND','TEST','over-refund',tip.id,NULL,2501);
    RAISE EXCEPTION 'OVER_REFUND';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'REFUND_LIMIT' THEN RAISE; END IF; END;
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
  IF (pilot_claim_finance(booking.id,false,200000,NULL)->>'dispatch')::boolean IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'REPEATED_REFUND_POST'; END IF;
  UPDATE refunds SET provider_reference='test-'||refund_id WHERE id=refund_id;
  PERFORM pilot_finish_refund(refund_id,'test-'||refund_id,'failed');
  IF EXISTS(SELECT FROM financial_ledger_entries WHERE booking_id=booking.id AND entry_type='REFUND')
    OR NOT EXISTS(SELECT FROM bookings WHERE id=booking.id AND risk_state='HELD' AND settlement_state='HELD')
    THEN RAISE EXCEPTION 'FAILED_REFUND_NOT_ESCALATED'; END IF;
  command:=pilot_operator(booking.id,operator_id,'APPROVED_REFUND','TEST','refund-retry',p.id,NULL,p.amount_cents);
  refund_id:=(command.after_state->>'refund_id')::uuid;
  claim:=pilot_claim_finance(booking.id,false,200000,NULL);
  UPDATE refunds SET provider_reference='test-'||refund_id WHERE id=refund_id;
  PERFORM pilot_finish_refund(refund_id,'test-'||refund_id,'processed');
  IF NOT EXISTS(SELECT FROM bookings WHERE id=booking.id AND recovery_state='RESOLVED' AND payment_state='REFUNDED')
    OR (SELECT sum(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END) FROM financial_ledger_entries WHERE booking_id=booking.id)<>0
    THEN RAISE EXCEPTION 'RECOVERY_REFUND_FAILED'; END IF;

  -- Cancellation before or after the provider callback opens a single refund,
  -- while a contested no-show freezes further payment and settlement.
  FOREACH stage IN ARRAY ARRAY['cancel_first','pay_first','no_show'] LOOP
    booking:=pilot_hold(first_slot,svc,provider,cust,tid,gen_random_uuid(),100001);
    p:=pilot_payment_intent(booking.id,cust,'DEPOSIT','card',30001,200000,'kj-'||gen_random_uuid());
    receipt:='after-close-'||p.id;
    proof:=jsonb_build_object('id',p.id,'reference',p.reference,'currency','NGN','status','success','domain','test','amount',p.amount_cents);
    INSERT INTO provider_events(provider,provider_event_id,event_type,provider_reference,signature_valid,payload,status)
      VALUES('paystack',receipt,'test.fixture',p.reference,true,proof,'VERIFIED');
    IF stage='cancel_first' THEN
      PERFORM transition_booking_fulfillment(booking.id,'CANCELLED',cust,'CUSTOMER','TEST',gen_random_uuid(),booking.id||'cancel');
    END IF;
    FOR attempt IN 1..2 LOOP PERFORM process_verified_payment(p.id,receipt,gen_random_uuid(),proof); END LOOP;
    IF stage='pay_first' THEN
      PERFORM transition_booking_fulfillment(booking.id,'CANCELLED',worker,'PROVIDER','TEST',gen_random_uuid(),booking.id||'cancel');
    END IF;
    IF stage='no_show' THEN
      PERFORM transition_booking_fulfillment(booking.id,'NO_SHOW',worker,'PROVIDER','TEST',gen_random_uuid(),booking.id||'no-show');
      PERFORM transition_booking_fulfillment(booking.id,'DISPUTED',cust,'CUSTOMER','TEST',gen_random_uuid(),booking.id||'dispute');
      IF NOT EXISTS(SELECT FROM bookings WHERE id=booking.id AND status='disputed' AND fulfillment_state='DISPUTED'
        AND risk_state='HELD' AND settlement_state='HELD') THEN RAISE EXCEPTION 'DISPUTE_NOT_HELD'; END IF;
    ELSIF (SELECT count(*) FROM refunds WHERE booking_id=booking.id AND amount=30001 AND approval_state='PENDING')<>1
      OR NOT EXISTS(SELECT FROM bookings WHERE id=booking.id AND status='cancelled' AND payment_state='REFUND_PENDING'
        AND settlement_state='HELD') THEN RAISE EXCEPTION 'CANCEL_PAYMENT_ORDER: %',stage;
    END IF;
  END LOOP;
END $$;
ROLLBACK;

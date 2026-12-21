-- One pilot policy. All prices and journal postings below are integer kobo.
-- The service role is the only writer. Customer identity comes from the verified session.
INSERT INTO runtime_schema_versions(version) VALUES ('20261221020000_pilot_commerce') ON CONFLICT DO NOTHING;

ALTER TABLE payments ADD COLUMN IF NOT EXISTS checkout_url text,
  ADD COLUMN IF NOT EXISTS sandbox_transaction_id text;
CREATE UNIQUE INDEX IF NOT EXISTS payments_sandbox_transaction_unique ON payments(sandbox_transaction_id)
  WHERE sandbox_transaction_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payments_pilot_single_intent ON payments(booking_id,purpose)
  WHERE status IN ('initialized','successful') AND metadata->>'policy'='ng-pilot-v1';
CREATE UNIQUE INDEX IF NOT EXISTS settlements_pilot_unique ON settlements(booking_id)
  WHERE metadata->>'policy_version'='ng-pilot-v1';
CREATE UNIQUE INDEX IF NOT EXISTS settlements_provider_reference ON settlements(provider_reference) WHERE provider_reference IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS refunds_one_provider_effect ON refunds(provider_reference) WHERE provider_reference IS NOT NULL;

-- Construct the price and obtain the existing R2 locked reservation in one transaction.
CREATE OR REPLACE FUNCTION pilot_hold(
  target_slot uuid, target_service uuid, target_provider uuid, target_customer uuid, target_tenant uuid,
  request_key uuid, expected_price bigint, target_notes text DEFAULT NULL
) RETURNS bookings LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE item bookings; svc services; slot booking_slots; fee bigint; deposit bigint; snapshot uuid;
BEGIN
  IF request_key IS NULL OR NOT EXISTS(SELECT FROM users WHERE id=target_customer AND tenant_id=target_tenant
    AND role='client' AND is_active) THEN RAISE EXCEPTION 'CUSTOMER_REQUIRED'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(request_key::text,0));
  SELECT * INTO item FROM bookings WHERE idempotency_key=request_key;
  IF FOUND THEN
    IF item.tenant_id<>target_tenant OR item.client_id<>target_customer OR item.slot_id<>target_slot
      OR item.artisan_id<>target_provider OR item.service_id<>target_service THEN RAISE EXCEPTION 'REQUEST_CONFLICT'; END IF;
    RETURN item;
  END IF;
  SELECT * INTO svc FROM services WHERE id=target_service AND artisan_id=target_provider
    AND tenant_id=target_tenant AND is_active AND status='published' AND currency='NGN' FOR SHARE;
  IF NOT FOUND OR svc.price_cents<100 OR svc.price_cents>9007199254740991
    OR (expected_price IS NOT NULL AND svc.price_cents<>expected_price) THEN RAISE EXCEPTION 'STALE_SERVICE'; END IF;
  PERFORM 1 FROM artisans WHERE id=target_provider AND tenant_id=target_tenant AND verified AND is_active
    AND onboarding_status='verified' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'UNPUBLISHED_PROVIDER'; END IF;
  SELECT * INTO slot FROM booking_slots WHERE id=target_slot AND tenant_id=target_tenant
    AND service_id=target_service AND artisan_id=target_provider FOR UPDATE;
  IF NOT FOUND OR slot.status<>'available' OR slot.start_at<=clock_timestamp()
    OR slot.end_at<slot.start_at+make_interval(mins=>svc.duration_minutes)
    THEN RAISE EXCEPTION 'SLOT_UNAVAILABLE'; END IF;
  SELECT round(svc.price_cents*platform_fee_percent/100)::bigint INTO fee FROM tenants WHERE id=target_tenant;
  IF fee IS NULL OR fee<0 OR fee>=svc.price_cents THEN RAISE EXCEPTION 'INVALID_FEE'; END IF;
  deposit:=(svc.price_cents*3+9)/10;
  INSERT INTO quote_snapshots(tenant_id,slot_id,service_id,customer_id,currency,subtotal,total,pricing_version,
    policy_version,expires_at,payment_arrangement,payment_method,service_base,service_price,customer_total,
    provider_fee,amount_due_now,amount_due_at_service,amount_outstanding,provider_gross_entitlement,
    provider_net_entitlement,kajola_gross_revenue,kajola_net_revenue,settlement_amount)
  VALUES(target_tenant,target_slot,target_service,target_customer,'NGN',svc.price_cents,svc.price_cents,
    'booking-v3','ng-pilot-v1',clock_timestamp()+interval '5 minutes','DEPOSIT','bank_transfer',svc.price_cents,
    svc.price_cents,svc.price_cents,fee,deposit,svc.price_cents-deposit,svc.price_cents,svc.price_cents,
    svc.price_cents-fee,fee,fee,svc.price_cents-fee) RETURNING id INTO snapshot;
  item:=create_slot_hold(target_slot,target_service,target_customer,target_tenant,snapshot,request_key,5,NULL);
  UPDATE bookings SET deposit_amount_kobo=deposit,notes=left(target_notes,500) WHERE id=item.id RETURNING * INTO item;
  RETURN item;
END $$;

-- Intent creation is serialized against cancellation, fulfillment, other payments and settlement.
-- Never give a second checkout reference for an uncertain provider result.
CREATE OR REPLACE FUNCTION pilot_payment_intent(target_booking uuid, target_customer uuid,
  target_purpose text, target_method text, requested_amount bigint, ceiling_kobo bigint, new_reference text)
RETURNS payments LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b bookings; q quote_snapshots; p payments; tip_id uuid; collected bigint; due bigint; fee bigint:=0;
BEGIN
  SELECT * INTO b FROM bookings WHERE id=target_booking AND client_id=target_customer FOR UPDATE;
  IF NOT FOUND OR b.refund_state<>'NONE' OR b.risk_state<>'PASSED' OR b.reconciliation_state='EXCEPTION'
    OR b.recovery_state NOT IN ('NONE','ACCEPTED','RESOLVED') THEN RAISE EXCEPTION 'BOOKING_NOT_PAYABLE'; END IF;
  SELECT * INTO q FROM quote_snapshots WHERE id=b.quote_snapshot_id AND customer_id=target_customer
    AND tenant_id=b.tenant_id AND policy_version='ng-pilot-v1' AND currency='NGN';
  IF NOT FOUND OR target_method NOT IN ('card','bank_transfer','payment_link')
    OR target_purpose NOT IN ('DEPOSIT','BALANCE','TIP') THEN RAISE EXCEPTION 'INVALID_ARRANGEMENT'; END IF;
  SELECT coalesce(sum(amount_cents),0) INTO collected FROM payments
    WHERE booking_id=b.id AND status='successful' AND purpose<>'TIP';
  IF target_purpose='DEPOSIT' THEN
    IF b.status NOT IN ('held','awaiting_payment') OR b.hold_state<>'ACTIVE' OR b.held_until<=clock_timestamp()
      OR q.expires_at<=clock_timestamp() OR collected<>0 OR NOT EXISTS(
        SELECT 1 FROM booking_slots WHERE id=b.slot_id AND booking_id=b.id AND status='held'
      ) OR NOT EXISTS(SELECT 1 FROM artisans WHERE id=b.artisan_id AND verified AND is_active AND onboarding_status='verified')
      THEN RAISE EXCEPTION 'HOLD_EXPIRED_OR_INELIGIBLE'; END IF;
    due:=q.amount_due_now;
    fee:=floor(q.provider_fee::numeric*due/q.customer_total)::bigint;
  ELSIF target_purpose='BALANCE' THEN
    IF b.status NOT IN ('confirmed','checked_in','in_progress','completed') OR collected<>q.amount_due_now
      THEN RAISE EXCEPTION 'BALANCE_NOT_DUE'; END IF;
    due:=q.customer_total-collected;
    fee:=q.provider_fee-floor(q.provider_fee::numeric*collected/q.customer_total)::bigint;
  ELSE
    IF b.fulfillment_state<>'COMPLETED' OR collected<>q.customer_total OR requested_amount IS NULL
      OR EXISTS(SELECT 1 FROM settlements WHERE booking_id=b.id) THEN RAISE EXCEPTION 'TIP_NOT_ALLOWED'; END IF;
    due:=requested_amount;
  END IF;
  IF due<=0 OR ceiling_kobo IS NULL OR due>ceiling_kobo OR due>9007199254740991
    OR (requested_amount IS NOT NULL AND due<>requested_amount) THEN RAISE EXCEPTION 'INVALID_AMOUNT'; END IF;
  SELECT * INTO p FROM payments WHERE booking_id=b.id AND purpose=target_purpose
    AND status IN ('initialized','successful') LIMIT 1;
  IF FOUND THEN
    IF p.status<>'initialized' OR p.amount_cents<>due OR p.payment_method<>target_method
      THEN RAISE EXCEPTION 'EXISTING_INTENT_CONFLICT'; END IF;
    RETURN p;
  END IF;
  IF target_purpose='TIP' THEN
    INSERT INTO gratuities(tenant_id,booking_id,customer_id,artisan_id,amount_kobo,beneficiary_id,idempotency_key)
    VALUES(b.tenant_id,b.id,b.client_id,b.artisan_id,due,b.artisan_id,'tip:'||b.id)
    ON CONFLICT(booking_id) DO UPDATE SET payment_status='PENDING'
      WHERE gratuities.payment_status IN ('PENDING','FAILED') AND gratuities.amount_kobo=excluded.amount_kobo
    RETURNING id INTO tip_id;
    IF tip_id IS NULL THEN RAISE EXCEPTION 'EXISTING_TIP_CONFLICT'; END IF;
  END IF;
  INSERT INTO payments(tenant_id,booking_id,amount_cents,amount,currency,provider,provider_reference,reference,
    platform_fee_cents,net_amount_cents,payment_arrangement,payment_method,expected_amount,outstanding_amount,
    quote_snapshot_id,purpose,status,gratuity_id,metadata)
  VALUES(b.tenant_id,b.id,due,due,'NGN','paystack',new_reference,new_reference,fee,due-fee,
    q.payment_arrangement,target_method,due,due,q.id,target_purpose,'initialized',tip_id,
    jsonb_build_object('policy','ng-pilot-v1','mode','sandbox','initiated_by',target_customer)) RETURNING * INTO p;
  IF target_purpose='DEPOSIT' THEN
    UPDATE bookings SET status='awaiting_payment',booking_state='PENDING_PAYMENT',payment_state='INTENT_CREATED',
      payment_reference=new_reference WHERE id=b.id;
  END IF;
  INSERT INTO booking_transition_audit(tenant_id,booking_id,payment_id,transition_type,state_machine,state_to,
    actor,correlation_id,causation_id) VALUES(b.tenant_id,b.id,p.id,'payment.intent_created','PAYMENT',
    'INTENT_CREATED',jsonb_build_object('customer_id',target_customer),p.id,new_reference);
  RETURN p;
END $$;

-- Each journal transfer has exactly two opposite postings in the same statement.
CREATE OR REPLACE FUNCTION pilot_post(target_booking bookings, target_payment uuid, debit_account text,
  credit_account text, kobo bigint, journal_key text, evidence jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF kobo=0 THEN RETURN; END IF;
  IF kobo<0 OR debit_account=credit_account THEN RAISE EXCEPTION 'INVALID_JOURNAL'; END IF;
  INSERT INTO financial_ledger_entries(tenant_id,booking_id,payment_id,entry_type,direction,amount,currency,idempotency_key,metadata)
  VALUES(target_booking.tenant_id,target_booking.id,target_payment,debit_account,'DEBIT',kobo,'NGN',journal_key||':dr',evidence),
    (target_booking.tenant_id,target_booking.id,target_payment,credit_account,'CREDIT',kobo,'NGN',journal_key||':cr',evidence);
END $$;

-- Provider data is first verified by the Edge handler. Bind its durable, minimized
-- receipt to the specific intent again under lock before applying any effect.
CREATE OR REPLACE FUNCTION process_verified_payment(
  target_payment_id uuid, target_provider_event_id text, target_correlation_id uuid,
  verification_payload jsonb DEFAULT '{}'
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE pay payments; book bookings; event_row provider_events; recovery recovery_cases; recovery_id uuid; requires_hold boolean; valid_hold boolean;
  proof jsonb; fee bigint; after_payment text; total_collected bigint;
BEGIN
  SELECT b.* INTO book FROM bookings b JOIN payments p ON b.id=p.booking_id WHERE p.id=target_payment_id FOR UPDATE OF b;
  IF NOT FOUND THEN RAISE EXCEPTION 'BOOKING_NOT_FOUND'; END IF;
  SELECT * INTO pay FROM payments WHERE id=target_payment_id FOR UPDATE;
  SELECT * INTO event_row FROM provider_events WHERE provider=pay.provider AND provider_event_id=target_provider_event_id FOR UPDATE;
  IF NOT FOUND OR NOT event_row.signature_valid OR event_row.status NOT IN ('VERIFIED','PROCESSED')
    OR event_row.provider_reference IS DISTINCT FROM pay.reference OR pay.tenant_id<>book.tenant_id
    OR pay.provider<>'paystack' OR pay.currency<>'NGN' OR pay.metadata->>'mode' IS DISTINCT FROM 'sandbox'
    OR pay.quote_snapshot_id IS DISTINCT FROM book.quote_snapshot_id THEN RAISE EXCEPTION 'UNVERIFIED_RECEIPT'; END IF;
  proof:=event_row.payload;
  IF proof->>'reference' IS DISTINCT FROM pay.reference OR proof->>'domain' IS DISTINCT FROM 'test'
    OR proof->>'status' IS DISTINCT FROM 'success' OR proof->>'currency' IS DISTINCT FROM 'NGN'
    OR proof->>'amount' IS DISTINCT FROM pay.amount_cents::text OR nullif(proof->>'id','') IS NULL
    OR pay.expected_amount IS DISTINCT FROM pay.amount_cents THEN RAISE EXCEPTION 'PAYMENT_BINDING_MISMATCH'; END IF;
  IF pay.status::text='successful' THEN
    -- A second verified transaction cannot be acknowledged as a replay of the first.
    IF pay.sandbox_transaction_id IS DISTINCT FROM (proof->>'id') THEN
      RAISE EXCEPTION 'TRANSACTION_BINDING_MISMATCH';
    END IF;
    UPDATE provider_events SET status='PROCESSED',processed_at=COALESCE(processed_at,now()),error_message=NULL WHERE id=event_row.id;
    RETURN jsonb_build_object('cached',true,'payment_state',book.payment_state,'booking_state',book.booking_state,
      'fulfillment_state',book.fulfillment_state,'settlement_state',book.settlement_state,'recovery_state',book.recovery_state);
  END IF;
  IF pay.status<>'initialized' THEN RAISE EXCEPTION 'PAYMENT_REQUIRES_RECONCILIATION'; END IF;
  UPDATE payments SET status='successful',paid_at=clock_timestamp(),sandbox_transaction_id=proof->>'id',
    raw_response=proof,checkout_url=NULL,updated_at=now() WHERE id=pay.id;
  fee:=pay.platform_fee_cents;
  PERFORM pilot_post(book,pay.id,CASE WHEN pay.purpose='TIP' THEN 'TIP' ELSE 'SERVICE_SUBTOTAL' END,
    'PROVIDER_RECEIVABLE',pay.amount_cents-fee,'payment:'||pay.id||':net',jsonb_build_object('receipt',event_row.id));
  PERFORM pilot_post(book,pay.id,'SERVICE_SUBTOTAL','KAJOLA_FEE',fee,
    'payment:'||pay.id||':fee',jsonb_build_object('receipt',event_row.id));
  SELECT coalesce(sum(amount_cents),0) INTO total_collected FROM payments
    WHERE booking_id=book.id AND status='successful' AND purpose<>'TIP';
  IF total_collected>book.total_amount_kobo THEN RAISE EXCEPTION 'OVERPAYMENT'; END IF;
  after_payment:=CASE WHEN total_collected=book.total_amount_kobo THEN 'CONFIRMED' ELSE 'PARTIALLY_PAID' END;
  UPDATE bookings SET deposit_paid=true,
    reconciliation_state=CASE WHEN reconciliation_state='EXCEPTION' THEN 'EXCEPTION' ELSE 'MATCHED' END WHERE id=book.id;
  requires_hold := book.booking_state IN ('DRAFT','HELD','PENDING_PAYMENT','EXPIRED')
    AND book.status::text IN ('pending','held','awaiting_payment','expired');
  valid_hold := book.hold_state='ACTIVE' AND book.held_until > now()
    AND book.status::text IN ('held','awaiting_payment')
    AND EXISTS (SELECT 1 FROM booking_slots s WHERE s.id=book.slot_id AND s.booking_id=book.id AND s.status='held');
  IF pay.purpose='TIP' THEN
    UPDATE gratuities SET payment_status='CONFIRMED',provider_entitlement=pay.amount_cents,settlement_state='ELIGIBLE'
      WHERE id=pay.gratuity_id AND booking_id=book.id AND amount_kobo=pay.amount_cents;
    IF NOT FOUND THEN RAISE EXCEPTION 'TIP_PAYMENT_BINDING_MISMATCH'; END IF;
  ELSIF book.status IN ('cancelled','no_show','disputed') OR book.refund_state<>'NONE' THEN
    INSERT INTO refunds(tenant_id,booking_id,payment_id,amount,reason,actor,idempotency_key)
      VALUES(book.tenant_id,book.id,pay.id,pay.amount_cents,'paid_after_close','{"type":"SYSTEM"}','refund:'||pay.id);
    UPDATE bookings SET payment_state='REFUND_PENDING',refund_state='REQUESTED',settlement_state='HELD' WHERE id=book.id;
  ELSIF NOT requires_hold THEN
    UPDATE bookings SET payment_state=after_payment,updated_at=now() WHERE id=book.id;
    INSERT INTO booking_transition_audit(tenant_id,booking_id,payment_id,transition_type,state_machine,state_from,state_to,
      correlation_id,causation_id,workflow_instance_id,claim_result,metadata)
    VALUES(book.tenant_id,book.id,pay.id,'payment.confirmed','PAYMENT',book.payment_state,after_payment,target_correlation_id,
      target_provider_event_id,book.flow_instance_id,'BOOKING_ALREADY_SCHEDULED',jsonb_build_object('provider_id',book.artisan_id,'staff_id',book.staff_id));
  ELSIF valid_hold THEN
    UPDATE bookings SET status='confirmed',booking_state='CONFIRMED',payment_state=after_payment,
      fulfillment_state='SCHEDULED',settlement_state='PENDING_ELIGIBILITY',hold_state='CONVERTED',
      recovery_state='NONE',confirmed_at=COALESCE(confirmed_at,now()),updated_at=now() WHERE id=book.id;
    UPDATE booking_slots SET status='booked',updated_at=now() WHERE id=book.slot_id AND booking_id=book.id;
    INSERT INTO booking_transition_audit(tenant_id,booking_id,payment_id,transition_type,state_machine,state_from,state_to,
      correlation_id,causation_id,workflow_instance_id,claim_result,metadata)
    VALUES(book.tenant_id,book.id,pay.id,'payment.confirmed','PAYMENT',book.payment_state,after_payment,target_correlation_id,
      target_provider_event_id,book.flow_instance_id,'HOLD_CONVERTED',jsonb_build_object('hold_id',book.id,'provider_id',book.artisan_id,'staff_id',book.staff_id));
  ELSE
    UPDATE booking_slots SET status='available',booking_id=NULL,held_by_user_id=NULL WHERE id=book.slot_id AND booking_id=book.id;
    INSERT INTO recovery_cases(tenant_id,booking_id,payment_id,state,failure_reason,original_slot_id,correlation_id,causation_id)
    VALUES(book.tenant_id,book.id,pay.id,'REQUIRED','LATE_PAYMENT_AFTER_HOLD_EXPIRY',book.slot_id,target_correlation_id,target_provider_event_id)
    ON CONFLICT(booking_id,failure_reason) DO UPDATE SET payment_id=EXCLUDED.payment_id,updated_at=now()
    RETURNING * INTO recovery;
    recovery_id := recovery.id;
    UPDATE bookings SET status='requires_recovery',booking_state='REQUIRES_RECOVERY',payment_state=after_payment,
      fulfillment_state='NOT_SCHEDULED',settlement_state='HELD',hold_state=CASE WHEN hold_state='ACTIVE' THEN 'EXPIRED' ELSE hold_state END,
      recovery_state='REQUIRED',updated_at=now() WHERE id=book.id;
    INSERT INTO recovery_recommendations(tenant_id,recovery_case_id,slot_id,rank,score,price_delta,reason)
    SELECT book.tenant_id,recovery.id,s.id,row_number() OVER(ORDER BY abs(extract(epoch FROM(s.start_at-book.starts_at))))::integer,
      1000000-abs(extract(epoch FROM(s.start_at-book.starts_at))),0,
      jsonb_build_object('same_provider',s.artisan_id=book.artisan_id,'same_service',s.service_id=book.service_id)
    FROM booking_slots s WHERE s.tenant_id=book.tenant_id AND s.service_id=book.service_id AND s.status='available'
      AND s.start_at > now() ORDER BY abs(extract(epoch FROM(s.start_at-book.starts_at))) LIMIT 5
    ON CONFLICT(recovery_case_id,slot_id) DO NOTHING;
    IF EXISTS(SELECT 1 FROM recovery_recommendations WHERE recovery_case_id=recovery.id) THEN
      UPDATE recovery_cases SET state='AWAITING_CUSTOMER',updated_at=now() WHERE id=recovery.id;
      UPDATE bookings SET recovery_state='AWAITING_CUSTOMER' WHERE id=book.id;
    END IF;
    INSERT INTO notifications(tenant_id,user_id,channel,title,body,payload,status,idempotency_key)
    VALUES(book.tenant_id,book.client_id,'in_app','Payment received — choose a new time',
      'Your original slot expired. Your money is protected; choose an alternative or request a refund.',
      jsonb_build_object('booking_id',book.id,'recovery_case_id',recovery.id),'QUEUED','recovery:'||recovery.id||':customer-options')
    ON CONFLICT(idempotency_key) DO NOTHING;
    INSERT INTO booking_transition_audit(tenant_id,booking_id,payment_id,recovery_case_id,transition_type,state_machine,state_from,state_to,
      correlation_id,causation_id,workflow_instance_id,claim_result,failure_category,metadata)
    VALUES(book.tenant_id,book.id,pay.id,recovery.id,'payment.late.recovery_required','RECOVERY','NONE','REQUIRED',
      target_correlation_id,target_provider_event_id,book.flow_instance_id,'ORIGINAL_SLOT_NOT_OWNED','LATE_PAYMENT',
      jsonb_build_object('hold_id',book.id,'original_slot_id',book.slot_id,'provider_id',book.artisan_id,'staff_id',book.staff_id));
  END IF;
  IF pay.purpose='BALANCE' AND book.fulfillment_state='COMPLETED' THEN
    PERFORM evaluate_booking_settlement(book.id);
  END IF;
  UPDATE provider_events SET status='PROCESSED',processed_at=now(),error_message=NULL
    WHERE id=event_row.id;
  SELECT * INTO book FROM bookings WHERE id=book.id;
  RETURN jsonb_build_object('cached',false,'payment_state',book.payment_state,'booking_state',book.booking_state,
    'fulfillment_state',book.fulfillment_state,'settlement_state',book.settlement_state,'recovery_state',book.recovery_state,
    'recovery_case_id',recovery_id);
END;
$$;

CREATE OR REPLACE FUNCTION process_verified_tip(target_payment_id uuid,target_provider_event_id text,target_correlation_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF NOT EXISTS(SELECT FROM payments WHERE id=target_payment_id AND purpose='TIP') THEN RAISE EXCEPTION 'TIP_REQUIRED'; END IF;
  RETURN process_verified_payment(target_payment_id,target_provider_event_id,target_correlation_id);
END $$;

-- The fulfillment contract allows a customer to dispute a provider's no-show decision.
CREATE OR REPLACE FUNCTION validate_booking_status_transition()
RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  IF TG_OP = 'INSERT' OR OLD.status = NEW.status THEN RETURN NEW; END IF;
  IF NOT (
    (OLD.status::text = 'held' AND NEW.status::text IN ('awaiting_payment','confirmed','expired','cancelled')) OR
    (OLD.status::text = 'pending' AND NEW.status::text IN ('held','awaiting_payment','cancelled')) OR
    (OLD.status::text = 'awaiting_payment' AND NEW.status::text IN ('paid','confirmed','expired','requires_recovery','in_progress','cancelled')) OR
    (OLD.status::text = 'expired' AND NEW.status::text IN ('requires_recovery','cancelled')) OR
    (OLD.status::text = 'requires_recovery' AND NEW.status::text IN ('confirmed','cancelled')) OR
    (OLD.status::text = 'paid' AND NEW.status::text IN ('confirmed','requires_recovery','cancelled')) OR
    (OLD.status::text = 'confirmed' AND NEW.status::text IN ('checked_in','in_progress','completed','cancelled','no_show')) OR
    (OLD.status::text = 'checked_in' AND NEW.status::text IN ('in_progress','completed','cancelled')) OR
    (OLD.status::text = 'in_progress' AND NEW.status::text IN ('completed','cancelled','disputed')) OR
    (OLD.status::text IN ('completed','no_show') AND NEW.status::text = 'disputed')
  ) THEN RAISE EXCEPTION 'Invalid booking status transition: % -> %', OLD.status, NEW.status; END IF;
  IF NEW.status::text = 'confirmed' AND NEW.confirmed_at IS NULL THEN NEW.confirmed_at = now(); END IF;
  IF NEW.status::text = 'completed' AND NEW.completed_at IS NULL THEN NEW.completed_at = now(); END IF;
  IF NEW.status::text = 'cancelled' AND NEW.cancelled_at IS NULL THEN NEW.cancelled_at = now(); END IF;
  RETURN NEW;
END;
$$;

-- Keep the existing state machine, but apply side effects in the same transaction.
CREATE OR REPLACE FUNCTION transition_booking_fulfillment(
  target_booking_id uuid, target_state text, target_actor_id uuid, target_actor_role text,
  target_reason_code text, target_correlation_id uuid, request_key text
) RETURNS bookings LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE book bookings; result bookings; authorized boolean := false; allowed boolean := false; next_status booking_status;
BEGIN
  SELECT * INTO book FROM bookings WHERE id=target_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BOOKING_NOT_FOUND'; END IF;
  authorized := (target_actor_role='CUSTOMER' AND (book.client_id=target_actor_id OR book.user_id=target_actor_id))
    OR (target_actor_role='PROVIDER' AND EXISTS(SELECT 1 FROM artisans a WHERE a.id=book.artisan_id AND a.user_id=target_actor_id))
    OR (target_actor_role='STAFF' AND EXISTS(SELECT 1 FROM staff_members s WHERE s.id=book.staff_id AND s.user_id=target_actor_id))
    OR (target_actor_role IN ('TENANT_ADMIN','OPERATOR') AND EXISTS(SELECT 1 FROM users u WHERE u.id=target_actor_id AND u.role::text IN ('tenant_admin','super_admin')));
  IF NOT authorized THEN RAISE EXCEPTION 'FULFILLMENT_FORBIDDEN' USING ERRCODE='42501'; END IF;
  IF EXISTS(SELECT FROM fulfillment_transition_audit WHERE idempotency_key=request_key
    AND booking_id=book.id AND actor_id=target_actor_id AND state_to=target_state) THEN RETURN book; END IF;
  IF book.fulfillment_state=target_state THEN RETURN book; END IF;
  allowed :=
    (book.fulfillment_state='SCHEDULED' AND target_state='PROVIDER_ACKNOWLEDGED' AND target_actor_role IN ('PROVIDER','STAFF','TENANT_ADMIN')) OR
    (book.fulfillment_state='PROVIDER_ACKNOWLEDGED' AND target_state='CUSTOMER_CHECKED_IN' AND target_actor_role IN ('CUSTOMER','PROVIDER','STAFF')) OR
    (book.fulfillment_state='CUSTOMER_CHECKED_IN' AND target_state='IN_PROGRESS' AND target_actor_role IN ('PROVIDER','STAFF')) OR
    (book.fulfillment_state='IN_PROGRESS' AND target_state='COMPLETED' AND target_actor_role IN ('PROVIDER','STAFF')) OR
    (book.fulfillment_state IN ('SCHEDULED','PROVIDER_ACKNOWLEDGED') AND target_state='NO_SHOW' AND target_actor_role IN ('PROVIDER','STAFF')) OR
    (book.fulfillment_state IN ('NOT_SCHEDULED','SCHEDULED','PROVIDER_ACKNOWLEDGED','CUSTOMER_CHECKED_IN') AND target_state='CANCELLED' AND target_actor_role IN ('CUSTOMER','PROVIDER','TENANT_ADMIN')) OR
    (book.fulfillment_state IN ('IN_PROGRESS','COMPLETED','NO_SHOW') AND target_state='DISPUTED' AND target_actor_role IN ('CUSTOMER','PROVIDER','TENANT_ADMIN'));
  IF NOT allowed THEN RAISE EXCEPTION 'INVALID_FULFILLMENT_TRANSITION:%->%',book.fulfillment_state,target_state; END IF;
  IF target_state IN ('CANCELLED','NO_SHOW','DISPUTED') AND EXISTS(
    SELECT FROM settlements WHERE booking_id=book.id AND status='PROCESSING'
  ) THEN RAISE EXCEPTION 'SETTLEMENT_IN_FLIGHT'; END IF;
  IF target_actor_role='PROVIDER' AND NOT EXISTS(SELECT FROM artisans WHERE id=book.artisan_id AND is_active AND verified)
    THEN RAISE EXCEPTION 'INACTIVE_PROVIDER'; END IF;
  next_status := CASE target_state WHEN 'CUSTOMER_CHECKED_IN' THEN 'checked_in'::booking_status WHEN 'IN_PROGRESS' THEN 'in_progress'::booking_status
    WHEN 'COMPLETED' THEN 'completed'::booking_status WHEN 'NO_SHOW' THEN 'no_show'::booking_status
    WHEN 'CANCELLED' THEN 'cancelled'::booking_status WHEN 'DISPUTED' THEN 'disputed'::booking_status ELSE book.status END;
  UPDATE bookings SET fulfillment_state=target_state,status=next_status,
    booking_state=CASE WHEN target_state='COMPLETED' THEN 'COMPLETED' WHEN target_state='CANCELLED' THEN 'CANCELLED' ELSE booking_state END,
    acknowledged_at=CASE WHEN target_state='PROVIDER_ACKNOWLEDGED' THEN now() ELSE acknowledged_at END,
    checked_in_at=CASE WHEN target_state='CUSTOMER_CHECKED_IN' THEN now() ELSE checked_in_at END,
    service_started_at=CASE WHEN target_state='IN_PROGRESS' THEN now() ELSE service_started_at END,
    service_completed_at=CASE WHEN target_state='COMPLETED' THEN now() ELSE service_completed_at END,
    settlement_state=CASE WHEN target_state IN ('DISPUTED','CANCELLED','NO_SHOW') THEN 'HELD' ELSE settlement_state END,
    updated_at=now() WHERE id=book.id RETURNING * INTO result;
  INSERT INTO fulfillment_transition_audit(tenant_id,booking_id,actor_id,actor_role,state_from,state_to,reason_code,correlation_id,idempotency_key)
  VALUES(book.tenant_id,book.id,target_actor_id,target_actor_role,book.fulfillment_state,target_state,target_reason_code,target_correlation_id,request_key);
  IF target_state='CANCELLED' THEN
    UPDATE booking_slots SET status='available',held_by_user_id=NULL,booking_id=NULL
      WHERE id=book.slot_id AND booking_id=book.id;
    UPDATE bookings SET hold_state='RELEASED' WHERE id=book.id;
    INSERT INTO cancellation_decisions(tenant_id,booking_id,cancelled_by,actor_id,policy_version,
      reason_code,refund_amount,idempotency_key)
      SELECT book.tenant_id,book.id,CASE WHEN target_actor_role='CUSTOMER' THEN 'CUSTOMER'
        WHEN target_actor_role='PROVIDER' THEN 'PROVIDER' ELSE 'OPERATOR' END,
        target_actor_id,'ng-pilot-v1',target_reason_code,coalesce(sum(amount_cents),0),'cancel:'||book.id
      FROM payments WHERE booking_id=book.id AND status='successful';
    INSERT INTO refunds(tenant_id,booking_id,payment_id,amount,reason,actor,idempotency_key)
      SELECT book.tenant_id,book.id,p.id,p.amount_cents,'cancellation',
        jsonb_build_object('actor_id',target_actor_id),'refund:'||p.id
      FROM payments p WHERE p.booking_id=book.id AND p.status='successful'
      AND NOT EXISTS(SELECT FROM refunds r WHERE r.payment_id=p.id);
    IF FOUND THEN
      UPDATE bookings SET payment_state='REFUND_PENDING',refund_state='REQUESTED' WHERE id=book.id;
    END IF;
  ELSIF target_state='COMPLETED' THEN
    PERFORM freeze_provider_entitlement(book.id);
    PERFORM evaluate_booking_settlement(book.id);
  ELSIF target_state='DISPUTED' THEN
    UPDATE bookings SET risk_state='HELD' WHERE id=book.id;
    UPDATE settlements SET status='HELD' WHERE booking_id=book.id AND status='QUEUED';
  END IF;
  SELECT * INTO result FROM bookings WHERE id=book.id;
  RETURN result;
END $$;

-- Provider entitlement for service is immutable. Add confirmed tips when queuing a single settlement.
CREATE OR REPLACE FUNCTION evaluate_booking_settlement(target_booking_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE book bookings; blockers text[] := ARRAY[]::text[]; result_state text;
BEGIN
  SELECT * INTO book FROM bookings WHERE id=target_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BOOKING_NOT_FOUND'; END IF;
  IF book.payment_state <> 'CONFIRMED' THEN blockers := array_append(blockers,'PAYMENT_NOT_CONFIRMED'); END IF;
  IF NOT EXISTS(
    SELECT 1 FROM quote_snapshots q WHERE q.id=book.quote_snapshot_id AND
      COALESCE((SELECT sum(p.amount_cents) FROM payments p WHERE p.booking_id=book.id AND p.status::text='successful' AND p.purpose<>'TIP'),0) >= q.customer_total
  ) THEN blockers := array_append(blockers,'PAYMENT_NOT_FULLY_COLLECTED'); END IF;
  IF book.fulfillment_state <> 'COMPLETED' THEN blockers := array_append(blockers,'SERVICE_NOT_COMPLETED'); END IF;
  IF book.refund_state NOT IN ('NONE','FAILED') THEN blockers := array_append(blockers,'ACTIVE_REFUND'); END IF;
  IF book.fulfillment_state='DISPUTED' OR book.payment_state='DISPUTED' THEN blockers := array_append(blockers,'ACTIVE_DISPUTE'); END IF;
  IF book.recovery_state NOT IN ('NONE','RESOLVED','ACCEPTED') THEN blockers := array_append(blockers,'ACTIVE_RECOVERY'); END IF;
  IF NOT EXISTS(SELECT 1 FROM artisans a JOIN businesses bu ON bu.id=a.business_id WHERE a.id=book.artisan_id AND a.verified AND a.is_active AND bu.payout_state='READY' AND bu.lifecycle_status='ACTIVE')
    THEN blockers := array_append(blockers,'PROVIDER_NOT_ELIGIBLE'); END IF;
  IF book.risk_state <> 'PASSED' THEN blockers := array_append(blockers,'RISK_NOT_PASSED'); END IF;
  IF book.reconciliation_state NOT IN ('MATCHED','RESOLVED') OR EXISTS(
    SELECT FROM reconciliation_exceptions WHERE booking_id=book.id AND state IN ('OPEN','INVESTIGATING')
  ) THEN blockers:=array_append(blockers,'RECONCILIATION_REQUIRED'); END IF;
  IF EXISTS(SELECT FROM payments WHERE booking_id=book.id AND status='initialized') THEN
    blockers:=array_append(blockers,'PAYMENT_PENDING'); END IF;
  IF EXISTS(SELECT FROM settlements WHERE booking_id=book.id AND status IN ('SETTLED','REVERSED','PROCESSING','HELD','QUEUED')) THEN
    RETURN jsonb_build_object('booking_id',book.id,'eligible',false,'state',book.settlement_state,'blockers',ARRAY['ALREADY_QUEUED']);
  END IF;
  result_state := CASE WHEN cardinality(blockers)=0 THEN 'ELIGIBLE' WHEN book.settlement_state='HELD' THEN 'HELD' ELSE 'NOT_ELIGIBLE' END;
  UPDATE bookings SET settlement_state=result_state, updated_at=now() WHERE id=book.id;
  RETURN jsonb_build_object('booking_id',book.id,'eligible',cardinality(blockers)=0,'state',result_state,'blockers',to_jsonb(blockers));
END $$;
CREATE OR REPLACE FUNCTION queue_booking_settlement(target_booking_id uuid, request_key text, target_correlation_id uuid)
RETURNS settlements LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE book bookings; entitlement provider_entitlements; result settlements; eligibility jsonb;
BEGIN
  SELECT * INTO book FROM bookings WHERE id=target_booking_id FOR UPDATE;
  SELECT * INTO result FROM settlements WHERE booking_id=target_booking_id; IF FOUND THEN RETURN result; END IF;
  eligibility := evaluate_booking_settlement(target_booking_id);
  IF NOT (eligibility->>'eligible')::boolean THEN RAISE EXCEPTION 'SETTLEMENT_NOT_ELIGIBLE:%', eligibility->'blockers'; END IF;
  SELECT * INTO book FROM bookings WHERE id=target_booking_id FOR UPDATE;
  SELECT * INTO entitlement FROM provider_entitlements WHERE booking_id=target_booking_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'ENTITLEMENT_NOT_FOUND'; END IF;
  INSERT INTO settlements(tenant_id,booking_id,provider_id,amount,status,idempotency_key,entitlement_id,correlation_id,metadata)
  VALUES(book.tenant_id,book.id,book.artisan_id,entitlement.settlement_amount+
    coalesce((SELECT sum(provider_entitlement) FROM gratuities WHERE booking_id=book.id AND payment_status='CONFIRMED'),0),
    'QUEUED',request_key,entitlement.id,target_correlation_id,jsonb_build_object('policy_version',entitlement.policy_version))
  RETURNING * INTO result;
  UPDATE bookings SET settlement_state='QUEUED',updated_at=now() WHERE id=book.id;
  RETURN result;
END $$;

ALTER TABLE operator_commands DROP CONSTRAINT IF EXISTS operator_commands_command_type_check;
ALTER TABLE operator_commands ADD CONSTRAINT operator_commands_command_type_check CHECK(command_type IN
  ('SETTLEMENT_HOLD','SAFE_RETRY','APPROVED_REFUND','RECONCILIATION_RESOLVE','WORKFLOW_RECOVER','APPROVE_SANDBOX_RECIPIENT'));

-- The immutable operator record contains server-observed before/after state.
CREATE OR REPLACE FUNCTION pilot_operator(target_booking uuid, target_actor uuid, operation text,
  reason text, request_key text, target_payment uuid DEFAULT NULL, target_refund uuid DEFAULT NULL,
  requested_amount bigint DEFAULT NULL, sandbox_recipient text DEFAULT NULL)
RETURNS operator_commands LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE b bookings; p payments; cmd operator_commands; item refunds; before_value jsonb; after_value jsonb;
  remaining bigint; trace uuid:=gen_random_uuid(); action_key text;
BEGIN
  IF NOT EXISTS(SELECT FROM users WHERE id=target_actor AND role='super_admin' AND is_active)
    OR nullif(trim(reason),'') IS NULL OR nullif(trim(request_key),'') IS NULL THEN RAISE EXCEPTION 'OPERATOR_REQUIRED'; END IF;
  SELECT * INTO b FROM bookings WHERE id=target_booking FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS(SELECT FROM users WHERE id=target_actor AND tenant_id=b.tenant_id)
    THEN RAISE EXCEPTION 'BOOKING_NOT_FOUND'; END IF;
  action_key:='operator:'||b.id||':'||operation||':'||target_actor||':'||request_key;
  SELECT * INTO cmd FROM operator_commands WHERE idempotency_key=action_key;
  IF FOUND THEN RETURN cmd; END IF;
  before_value:=jsonb_build_object('settlement',b.settlement_state,'refund',b.refund_state,'risk',b.risk_state,
    'reconciliation',b.reconciliation_state);
  IF operation='APPROVE_SANDBOX_RECIPIENT' THEN
    IF sandbox_recipient IS NULL OR sandbox_recipient !~ '^RCP_[a-zA-Z0-9]+$' THEN RAISE EXCEPTION 'TEST_RECIPIENT_REQUIRED'; END IF;
    UPDATE businesses bu SET payout_state='READY',payment_policy=bu.payment_policy||jsonb_build_object('sandbox_recipient',sandbox_recipient)
      FROM artisans a WHERE a.business_id=bu.id AND a.id=b.artisan_id AND a.tenant_id=b.tenant_id AND a.verified AND a.is_active
      AND bu.tenant_id=b.tenant_id AND bu.lifecycle_status='ACTIVE';
    IF NOT FOUND THEN RAISE EXCEPTION 'VERIFIED_PROVIDER_REQUIRED'; END IF;
  ELSIF operation='SETTLEMENT_HOLD' THEN
    IF EXISTS(SELECT FROM settlements WHERE booking_id=b.id AND status IN ('PROCESSING','SETTLED')) THEN
      RAISE EXCEPTION 'TRANSFER_ALREADY_IN_FLIGHT'; END IF;
    UPDATE bookings SET settlement_state='HELD',risk_state='HELD' WHERE id=b.id;
    UPDATE settlements SET status='HELD' WHERE booking_id=b.id AND status IN ('QUEUED','FAILED');
  ELSIF operation='APPROVED_REFUND' THEN
    IF EXISTS(SELECT FROM settlements WHERE booking_id=b.id AND status IN ('PROCESSING','SETTLED')) THEN
      RAISE EXCEPTION 'REVERSE_TRANSFER_FIRST'; END IF;
    IF target_payment IS NOT NULL THEN
      SELECT * INTO p FROM payments WHERE id=target_payment AND booking_id=b.id AND status='successful' FOR UPDATE;
      IF NOT FOUND OR requested_amount IS NULL OR requested_amount<=0 THEN RAISE EXCEPTION 'INVALID_REFUND_PAYMENT'; END IF;
      SELECT p.amount_cents-coalesce(sum(amount),0) INTO remaining FROM refunds
        WHERE payment_id=p.id AND status<>'REFUND_FAILED';
      IF remaining<requested_amount THEN RAISE EXCEPTION 'REFUND_LIMIT'; END IF;
      INSERT INTO refunds(tenant_id,booking_id,payment_id,amount,reason,actor,idempotency_key,approval_state)
        VALUES(b.tenant_id,b.id,p.id,requested_amount,reason,jsonb_build_object('actor_id',target_actor),
          action_key,'APPROVED') RETURNING * INTO item;
    ELSE
      SELECT * INTO item FROM refunds WHERE booking_id=b.id AND status='REFUND_REQUESTED' AND approval_state='PENDING'
        AND (target_refund IS NULL OR id=target_refund) ORDER BY created_at LIMIT 1 FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'NO_PENDING_REFUND'; END IF;
      UPDATE refunds SET approval_state='APPROVED' WHERE id=item.id;
    END IF;
    UPDATE settlements SET status='HELD' WHERE booking_id=b.id AND status IN ('QUEUED','FAILED');
    UPDATE bookings SET refund_state='REQUESTED',payment_state='REFUND_PENDING',settlement_state='HELD' WHERE id=b.id;
  ELSIF operation='SAFE_RETRY' THEN
    IF b.risk_state<>'PASSED' OR b.refund_state<>'NONE' OR b.reconciliation_state NOT IN ('MATCHED','RESOLVED')
      OR b.fulfillment_state<>'COMPLETED' THEN RAISE EXCEPTION 'RETRY_BLOCKED'; END IF;
    UPDATE settlements SET status='QUEUED',provider_reference=NULL
      WHERE booking_id=b.id AND status='FAILED' AND attempts<3;
    IF NOT FOUND THEN RAISE EXCEPTION 'NO_FAILED_SETTLEMENT'; END IF;
    UPDATE bookings SET settlement_state='QUEUED' WHERE id=b.id;
  ELSIF operation='RECONCILIATION_RESOLVE' THEN
    IF EXISTS(SELECT FROM payments WHERE booking_id=b.id AND status='initialized') OR NOT EXISTS(
      SELECT FROM payments WHERE booking_id=b.id AND status='successful' AND sandbox_transaction_id IS NOT NULL
    ) OR b.fulfillment_state='DISPUTED' OR b.refund_state<>'NONE' THEN RAISE EXCEPTION 'RECONCILIATION_BLOCKED'; END IF;
    UPDATE reconciliation_exceptions SET state='RESOLVED',resolved_by=target_actor,resolution_reason=reason,resolved_at=now()
      WHERE booking_id=b.id AND state IN ('OPEN','INVESTIGATING');
    UPDATE bookings SET reconciliation_state='RESOLVED',risk_state='PASSED' WHERE id=b.id;
    UPDATE settlements SET status='QUEUED' WHERE booking_id=b.id AND status='HELD';
    IF FOUND THEN UPDATE bookings SET settlement_state='QUEUED' WHERE id=b.id; END IF;
  ELSE RAISE EXCEPTION 'UNKNOWN_OPERATOR_COMMAND';
  END IF;
  SELECT jsonb_build_object('settlement',settlement_state,'refund',refund_state,'risk',risk_state,
    'reconciliation',reconciliation_state,'refund_id',item.id,'test_recipient_approved',operation='APPROVE_SANDBOX_RECIPIENT') INTO after_value FROM bookings WHERE id=b.id;
  INSERT INTO operator_commands(tenant_id,actor_id,actor_role,command_type,resource_type,resource_id,
    reason_code,correlation_id,before_state,after_state,status,idempotency_key)
  VALUES(b.tenant_id,target_actor,'super_admin',operation,'booking',b.id,reason,trace,before_value,
    after_value,'EXECUTED',action_key) RETURNING * INTO cmd;
  RETURN cmd;
END $$;

-- A claimed request is never blindly issued twice. On an interrupted attempt
-- subsequent workers verify the stored provider reference or escalate ambiguity.
CREATE OR REPLACE FUNCTION pilot_claim_finance(target_booking uuid, allow_transfer boolean DEFAULT false, ceiling_kobo bigint DEFAULT 0, sandbox_recipient text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE b bookings; s settlements; a settlement_attempts; r refunds; p payments; dispatch boolean;
BEGIN
  SELECT * INTO b FROM bookings WHERE id=target_booking FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BOOKING_NOT_FOUND'; END IF;
  SELECT * INTO r FROM refunds WHERE booking_id=b.id AND approval_state='APPROVED'
    AND status IN ('REFUND_REQUESTED','REFUND_PROCESSING') ORDER BY created_at LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO p FROM payments WHERE id=r.payment_id AND booking_id=b.id AND sandbox_transaction_id IS NOT NULL
      AND status='successful';
    IF NOT FOUND THEN RAISE EXCEPTION 'PAYMENT_EVIDENCE_REQUIRED'; END IF;
    IF r.amount>coalesce(ceiling_kobo,0) THEN RAISE EXCEPTION 'REFUND_LIMIT'; END IF;
    dispatch:=r.status='REFUND_REQUESTED';
    IF dispatch THEN
      UPDATE refunds SET attempts=attempts+1,status='REFUND_PROCESSING',updated_at=now() WHERE id=r.id;
      UPDATE bookings SET refund_state='PROCESSING' WHERE id=b.id;
    END IF;
    RETURN jsonb_build_object('kind','refund','id',r.id,'amount',r.amount,'dispatch',dispatch,
      'reference',r.provider_reference,'transaction',p.sandbox_transaction_id,'payment_reference',p.reference);
  END IF;
  SELECT * INTO s FROM settlements WHERE booking_id=b.id AND status IN ('QUEUED','PROCESSING') FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('kind','empty'); END IF;
  IF allow_transfer IS NOT TRUE OR s.amount>coalesce(ceiling_kobo,0) THEN RAISE EXCEPTION 'TRANSFER_DISABLED'; END IF;
  dispatch:=s.status='QUEUED';
  IF dispatch THEN
    IF b.risk_state<>'PASSED' OR b.refund_state<>'NONE' OR b.reconciliation_state NOT IN ('MATCHED','RESOLVED')
      OR b.payment_state<>'CONFIRMED' OR b.fulfillment_state<>'COMPLETED' OR b.settlement_state<>'QUEUED'
      OR s.amount<=0 OR s.currency<>'NGN' OR s.metadata->>'policy_version' IS DISTINCT FROM 'ng-pilot-v1'
      OR EXISTS(SELECT FROM reconciliation_exceptions WHERE booking_id=b.id AND state IN ('OPEN','INVESTIGATING'))
      OR NOT EXISTS(SELECT FROM artisans ar JOIN businesses bu ON bu.id=ar.business_id WHERE ar.id=b.artisan_id
        AND bu.payment_policy->>'sandbox_recipient'=sandbox_recipient AND ar.is_active AND ar.verified AND bu.payout_state='READY' AND bu.lifecycle_status='ACTIVE')
      THEN RAISE EXCEPTION 'PAYOUT_BLOCKED'; END IF;
    a:=claim_settlement_attempt(s.id,gen_random_uuid());
    UPDATE settlements SET provider_reference='kj-'||id||'-'||a.attempt_number WHERE id=s.id RETURNING * INTO s;
  END IF;
  RETURN jsonb_build_object('kind','transfer','id',s.id,'amount',s.amount,'dispatch',dispatch,
    'reference',s.provider_reference,'attempt',s.attempts);
END $$;

CREATE OR REPLACE FUNCTION pilot_finish_refund(target_refund uuid, provider_id text, final_status text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE b bookings; r refunds; p payments; prior bigint; refunded bigint; fee bigint; full_return boolean;
BEGIN
  SELECT b0.* INTO b FROM bookings b0 JOIN refunds r0 ON r0.booking_id=b0.id WHERE r0.id=target_refund FOR UPDATE OF b0;
  SELECT * INTO r FROM refunds WHERE id=target_refund AND approval_state='APPROVED' FOR UPDATE;
  IF NOT FOUND OR r.provider_reference IS DISTINCT FROM provider_id OR provider_id IS NULL THEN RAISE EXCEPTION 'REFUND_BINDING'; END IF;
  IF r.status IN ('REFUND_SUCCEEDED','REFUND_FAILED') THEN
    IF (r.status='REFUND_SUCCEEDED') IS DISTINCT FROM (final_status='processed') THEN
      RAISE EXCEPTION 'CONFLICTING_REFUND_RECEIPT';
    END IF;
    RETURN;
  END IF;
  IF r.status<>'REFUND_PROCESSING' OR final_status IS NULL OR final_status NOT IN ('processed','failed') THEN RAISE EXCEPTION 'INVALID_REFUND_STATE'; END IF;
  IF final_status='failed' THEN
    UPDATE refunds SET status='REFUND_FAILED',updated_at=now() WHERE id=r.id;
    UPDATE bookings SET refund_state='FAILED',settlement_state='HELD',risk_state='HELD' WHERE id=b.id;
    RETURN;
  END IF;
  SELECT * INTO p FROM payments WHERE id=r.payment_id FOR UPDATE;
  SELECT coalesce(sum(amount),0) INTO prior FROM refunds WHERE payment_id=p.id AND status='REFUND_SUCCEEDED';
  refunded:=prior+r.amount;
  IF refunded>p.amount_cents THEN RAISE EXCEPTION 'REFUND_LIMIT'; END IF;
  fee:=floor(p.platform_fee_cents::numeric*refunded/p.amount_cents)-floor(p.platform_fee_cents::numeric*prior/p.amount_cents);
  PERFORM pilot_post(b,p.id,'PROVIDER_RECEIVABLE','REFUND',r.amount-fee,'refund:'||r.id||':net',jsonb_build_object('refund',r.id));
  PERFORM pilot_post(b,p.id,'KAJOLA_FEE','REFUND',fee,'refund:'||r.id||':fee',jsonb_build_object('refund',r.id));
  UPDATE refunds SET status='REFUND_SUCCEEDED',updated_at=now() WHERE id=r.id;
  IF p.purpose='TIP' THEN
    UPDATE gratuities SET provider_entitlement=p.amount_cents-refunded,
      payment_status=CASE WHEN refunded=p.amount_cents THEN 'REFUNDED' ELSE payment_status END WHERE id=p.gratuity_id;
  END IF;
  SELECT (SELECT sum(amount) FROM refunds WHERE booking_id=b.id AND status='REFUND_SUCCEEDED')=
    (SELECT sum(amount_cents) FROM payments WHERE booking_id=b.id AND status='successful') INTO full_return;
  UPDATE bookings SET refund_state=CASE WHEN full_return THEN 'REFUNDED' ELSE 'PARTIALLY_REFUNDED' END,
    payment_state=CASE WHEN full_return THEN 'REFUNDED' ELSE 'PARTIALLY_REFUNDED' END,settlement_state='HELD',
    recovery_state=CASE WHEN full_return AND recovery_state='REFUND_REQUIRED' THEN 'RESOLVED' ELSE recovery_state END
    WHERE id=b.id;
  IF full_return THEN UPDATE recovery_cases SET state='RESOLVED',resolved_at=now() WHERE booking_id=b.id AND state='REFUND_REQUIRED'; END IF;
END $$;

-- Reuse the attempt state machine, replacing its one-sided settlement posting.
CREATE OR REPLACE FUNCTION finish_settlement_attempt(
  target_settlement_id uuid, target_attempt_number integer, target_succeeded boolean,
  target_provider_reference text, target_failure_category text
) RETURNS settlements LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE item settlements; attempt settlement_attempts;
BEGIN
  PERFORM 1 FROM bookings b JOIN settlements s ON s.booking_id=b.id WHERE s.id=target_settlement_id FOR UPDATE OF b;
  SELECT * INTO item FROM settlements WHERE id=target_settlement_id FOR UPDATE;
  SELECT * INTO attempt FROM settlement_attempts WHERE settlement_id=target_settlement_id AND attempt_number=target_attempt_number FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'SETTLEMENT_ATTEMPT_NOT_FOUND'; END IF;
  IF attempt.state IN ('SUCCEEDED','FAILED') THEN
    IF attempt.provider_reference IS DISTINCT FROM target_provider_reference
      OR (attempt.state='SUCCEEDED') IS DISTINCT FROM target_succeeded THEN
      RAISE EXCEPTION 'CONFLICTING_TRANSFER_RECEIPT';
    END IF;
    RETURN item;
  END IF;
  IF item.provider_reference IS DISTINCT FROM target_provider_reference OR item.attempts<>target_attempt_number
    OR item.status<>'PROCESSING' THEN RAISE EXCEPTION 'SETTLEMENT_BINDING'; END IF;
  UPDATE settlement_attempts SET state=CASE WHEN target_succeeded THEN 'SUCCEEDED' ELSE 'FAILED' END,
    provider_reference=target_provider_reference,failure_category=target_failure_category,completed_at=now()
    WHERE id=attempt.id;
  UPDATE settlements SET status=CASE WHEN target_succeeded THEN 'SETTLED' ELSE 'FAILED' END,
    provider_reference=COALESCE(target_provider_reference,provider_reference),last_error=target_failure_category,updated_at=now()
    WHERE id=item.id RETURNING * INTO item;
  UPDATE bookings SET settlement_state=item.status WHERE id=item.booking_id;
  IF target_succeeded THEN
    PERFORM pilot_post((SELECT b FROM bookings b WHERE b.id=item.booking_id),NULL,'PROVIDER_RECEIVABLE','SETTLEMENT',
      item.amount,'settlement:'||item.id,jsonb_build_object('reference',target_provider_reference));
    UPDATE gratuities SET settlement_state='SETTLED',transferred_at=now() WHERE booking_id=item.booking_id AND payment_status='CONFIRMED';
  END IF;
  RETURN item;
END $$;

CREATE OR REPLACE FUNCTION pilot_reverse_transfer(target_id uuid, external_reference text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s settlements; b bookings;
BEGIN
  SELECT b0.* INTO b FROM bookings b0 JOIN settlements s0 ON s0.booking_id=b0.id WHERE s0.id=target_id FOR UPDATE OF b0;
  SELECT * INTO s FROM settlements WHERE id=target_id AND provider_reference=external_reference FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'UNKNOWN_SETTLEMENT'; END IF;
  IF s.status='REVERSED' THEN RETURN; END IF;
  IF s.status='PROCESSING' THEN
    s:=finish_settlement_attempt(s.id,s.attempts,false,external_reference,'REVERSED');
  ELSIF s.status='SETTLED' THEN
    PERFORM pilot_post(b,NULL,'SETTLEMENT','PROVIDER_RECEIVABLE',s.amount,'reverse:'||s.id,jsonb_build_object('reference',external_reference));
  ELSE RAISE EXCEPTION 'INVALID_REVERSAL';
  END IF;
  UPDATE settlements SET status='REVERSED',updated_at=now() WHERE id=s.id;
  UPDATE bookings SET settlement_state='REVERSED',risk_state='HELD',reconciliation_state='EXCEPTION' WHERE id=b.id;
  UPDATE gratuities SET settlement_state='REVERSED' WHERE booking_id=b.id;
  INSERT INTO reconciliation_exceptions(tenant_id,booking_id,settlement_id,exception_type,correlation_id,idempotency_key)
    VALUES(b.tenant_id,b.id,s.id,'FAILED_TRANSFER',gen_random_uuid(),'reverse:'||s.id);
END $$;

CREATE OR REPLACE FUNCTION pilot_reschedule(target_booking uuid, target_customer uuid,target_slot uuid,request_key uuid)
RETURNS bookings LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE b bookings; slot booking_slots;
BEGIN
  SELECT * INTO b FROM bookings WHERE id=target_booking AND client_id=target_customer FOR UPDATE;
  IF NOT FOUND OR b.status<>'confirmed' OR b.fulfillment_state NOT IN ('SCHEDULED','PROVIDER_ACKNOWLEDGED')
    OR b.refund_state<>'NONE' OR b.starts_at<=now() THEN RAISE EXCEPTION 'CANNOT_RESCHEDULE'; END IF;
  IF EXISTS(SELECT FROM booking_transition_audit WHERE booking_id=b.id AND transition_type='booking.rescheduled'
    AND causation_id=request_key::text) THEN RETURN b; END IF;
  SELECT * INTO slot FROM booking_slots WHERE id=target_slot AND tenant_id=b.tenant_id AND service_id=b.service_id
    AND artisan_id=b.artisan_id AND status='available' AND start_at>now() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'SLOT_UNAVAILABLE'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext(b.artisan_id::text));
  IF NOT marketplace_slot_open(slot) OR NOT EXISTS(SELECT FROM artisans WHERE id=b.artisan_id AND is_active AND verified)
    OR NOT EXISTS(SELECT FROM services WHERE id=b.service_id AND is_active AND status='published')
    THEN RAISE EXCEPTION 'SLOT_UNAVAILABLE'; END IF;
  UPDATE booking_slots SET booking_id=NULL,held_by_user_id=NULL,status='available' WHERE id=b.slot_id AND booking_id=b.id;
  UPDATE booking_slots SET booking_id=b.id,held_by_user_id=b.client_id,status='booked' WHERE id=slot.id;
  INSERT INTO booking_transition_audit(tenant_id,booking_id,transition_type,state_machine,state_from,state_to,actor,correlation_id,causation_id)
    VALUES(b.tenant_id,b.id,'booking.rescheduled','SLOT',b.slot_id::text,slot.id::text,
      jsonb_build_object('customer_id',target_customer),request_key,request_key::text);
  UPDATE bookings SET slot_id=slot.id,starts_at=slot.start_at,ends_at=slot.end_at,fulfillment_state='SCHEDULED',
    acknowledged_at=NULL WHERE id=b.id RETURNING * INTO b;
  PERFORM emit_system_event(b.tenant_id,'booking.rescheduled',jsonb_build_object('booking_id',b.id,'slot_id',slot.id),
    'bookings','system','booking',request_key);
  RETURN b;
END $$;

CREATE OR REPLACE FUNCTION pilot_review(target_booking uuid,target_customer uuid,stars int,review_text text,tags text[])
RETURNS reviews LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE b bookings; item reviews;
BEGIN
  SELECT * INTO b FROM bookings WHERE id=target_booking AND client_id=target_customer FOR UPDATE;
  IF NOT FOUND OR b.fulfillment_state<>'COMPLETED' OR b.status<>'completed' THEN RAISE EXCEPTION 'REVIEW_NOT_ALLOWED'; END IF;
  SELECT * INTO item FROM reviews WHERE booking_id=b.id;
  IF FOUND THEN
    IF item.rating<>stars OR item.comment IS DISTINCT FROM review_text THEN RAISE EXCEPTION 'ALREADY_REVIEWED'; END IF;
    RETURN item;
  END IF;
  INSERT INTO reviews(tenant_id,booking_id,user_id,client_id,artisan_id,rating,comment)
    VALUES(b.tenant_id,b.id,target_customer,target_customer,b.artisan_id,stars,review_text) RETURNING * INTO item;
  INSERT INTO review_tags(review_id,tag) SELECT item.id,unnest(tags);
  PERFORM update_artisan_stats(b.artisan_id);
  RETURN item;
END $$;

-- Only allow a pending recovery to request one refund. Keep previously accepted alternatives final.
CREATE OR REPLACE FUNCTION request_recovery_refund(
  target_recovery_case_id uuid, target_customer_id uuid, request_key text
) RETURNS refunds LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE recovery recovery_cases; book bookings; pay payments; result refunds;
BEGIN
  SELECT * INTO recovery FROM recovery_cases WHERE id=target_recovery_case_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'RECOVERY_CASE_NOT_FOUND'; END IF;
  SELECT * INTO book FROM bookings WHERE id=recovery.booking_id FOR UPDATE;
  IF book.client_id <> target_customer_id THEN RAISE EXCEPTION 'RECOVERY_FORBIDDEN' USING ERRCODE='42501'; END IF;
  SELECT * INTO result FROM refunds WHERE booking_id=book.id AND payment_id=recovery.payment_id LIMIT 1;
  IF FOUND THEN RETURN result; END IF;
  IF recovery.state NOT IN ('REQUIRED','ALTERNATIVES_AVAILABLE','AWAITING_CUSTOMER','REFUND_REQUIRED') THEN
    RAISE EXCEPTION 'RECOVERY_NOT_REFUNDABLE'; END IF;
  SELECT * INTO pay FROM payments WHERE id=recovery.payment_id AND booking_id=book.id AND status='successful' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_PAYMENT_REQUIRED'; END IF;
  INSERT INTO refunds(tenant_id,booking_id,payment_id,amount,reason,actor,idempotency_key)
  VALUES(recovery.tenant_id,book.id,pay.id,pay.amount_cents,'late_payment_recovery',
    jsonb_build_object('type','CUSTOMER','id',target_customer_id),request_key)
  ON CONFLICT(idempotency_key) DO UPDATE SET idempotency_key=EXCLUDED.idempotency_key RETURNING * INTO result;
  UPDATE recovery_cases SET state='REFUND_REQUIRED',updated_at=now() WHERE id=recovery.id AND state NOT IN ('RESOLVED');
  UPDATE bookings SET refund_state='REQUESTED',recovery_state='REFUND_REQUIRED',payment_state='REFUND_PENDING',settlement_state='HELD',updated_at=now() WHERE id=book.id;
  INSERT INTO booking_transition_audit(tenant_id,booking_id,payment_id,recovery_case_id,transition_type,state_machine,state_from,state_to,
    actor,correlation_id,causation_id,workflow_instance_id,claim_result)
  VALUES(book.tenant_id,book.id,pay.id,recovery.id,'recovery.refund.requested','RECOVERY',recovery.state,'REFUND_REQUIRED',
    jsonb_build_object('type','CUSTOMER','id',target_customer_id),recovery.correlation_id,request_key,book.flow_instance_id,'REFUND_REQUESTED')
  ON CONFLICT DO NOTHING;
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION pilot_commerce_event()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE topic text; booking_ref uuid; effect uuid; snapshot jsonb:=to_jsonb(NEW);
BEGIN
  IF TG_OP='UPDATE' AND OLD.status=NEW.status THEN RETURN NEW; END IF;
  topic:=CASE
    WHEN TG_TABLE_NAME='bookings' AND NEW.status::text IN ('cancelled','expired','no_show','disputed') THEN 'booking.'||NEW.status::text
    WHEN TG_TABLE_NAME='payments' AND NEW.status::text='failed' THEN 'payment.failed'
    WHEN TG_TABLE_NAME='refunds' AND NEW.status::text IN ('REFUND_REQUESTED','REFUND_SUCCEEDED','REFUND_FAILED')
      THEN lower(replace(NEW.status::text,'REFUND_','refund.'))
    WHEN TG_TABLE_NAME='settlements' AND NEW.status::text IN ('QUEUED','SETTLED','FAILED','REVERSED') THEN 'settlement.'||lower(NEW.status::text)
    ELSE NULL END;
  IF topic IS NULL THEN RETURN NEW; END IF;
  booking_ref:=coalesce((snapshot->>'booking_id')::uuid,NEW.id);
  effect:=NEW.id;
  IF TG_TABLE_NAME='settlements' AND NEW.status::text='FAILED' THEN
    SELECT id INTO effect FROM settlement_attempts WHERE settlement_id=NEW.id AND attempt_number=(snapshot->>'attempts')::integer;
  END IF;
  PERFORM emit_system_event(NEW.tenant_id,topic,jsonb_build_object('id',NEW.id,'booking_id',booking_ref,
    'status',NEW.status,'client_id',snapshot->>'client_id','artisan_id',snapshot->>'artisan_id'),
    TG_TABLE_NAME,'system',split_part(topic,'.',1),effect);
  RETURN NEW;
END $$;
CREATE TRIGGER pilot_booking_event AFTER UPDATE OF status ON bookings FOR EACH ROW EXECUTE FUNCTION pilot_commerce_event();
CREATE TRIGGER pilot_payment_event AFTER UPDATE OF status ON payments FOR EACH ROW EXECUTE FUNCTION pilot_commerce_event();
CREATE TRIGGER pilot_refund_event AFTER INSERT OR UPDATE OF status ON refunds FOR EACH ROW EXECUTE FUNCTION pilot_commerce_event();
CREATE TRIGGER pilot_settlement_event AFTER INSERT OR UPDATE OF status ON settlements FOR EACH ROW EXECUTE FUNCTION pilot_commerce_event();

-- Preserve the original service-only grants on replaced RPCs. New functions deny PostgREST direct client mutation.
REVOKE INSERT,UPDATE,DELETE ON payments,bookings,booking_slots,reviews,review_tags,gratuities,settlements,
  refunds,financial_ledger_entries,provider_events,provider_entitlements,operator_commands FROM anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON payments,bookings,booking_slots,reviews,review_tags,gratuities,settlements,
  refunds,financial_ledger_entries,provider_events,provider_entitlements,operator_commands TO service_role;
REVOKE ALL ON FUNCTION pilot_hold(uuid,uuid,uuid,uuid,uuid,uuid,bigint,text),
  pilot_payment_intent(uuid,uuid,text,text,bigint,bigint,text),
  pilot_post(bookings,uuid,text,text,bigint,text,jsonb),
  pilot_operator(uuid,uuid,text,text,text,uuid,uuid,bigint,text),
  pilot_claim_finance(uuid,boolean,bigint,text),
  pilot_finish_refund(uuid,text,text),
  pilot_reverse_transfer(uuid,text),
  pilot_reschedule(uuid,uuid,uuid,uuid),
  pilot_review(uuid,uuid,int,text,text[]),
  pilot_commerce_event() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION pilot_hold(uuid,uuid,uuid,uuid,uuid,uuid,bigint,text),
  pilot_payment_intent(uuid,uuid,text,text,bigint,bigint,text),
  pilot_operator(uuid,uuid,text,text,text,uuid,uuid,bigint,text),
  pilot_claim_finance(uuid,boolean,bigint,text),
  pilot_finish_refund(uuid,text,text),
  pilot_reverse_transfer(uuid,text),
  pilot_reschedule(uuid,uuid,uuid,uuid),
  pilot_review(uuid,uuid,int,text,text[]) TO service_role;

-- B13/B26. All effects use the existing workflow, event and notification tables.
-- PostgREST upsert and emit_system_event require unconditional conflict targets.
CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_effect ON notifications(idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_system_event_effect ON system_events(dedup_key);
ALTER TABLE automation_rules ADD COLUMN IF NOT EXISTS template_key text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_default_automation_rule ON automation_rules(tenant_id,template_key);
ALTER TABLE system_events
  ADD COLUMN IF NOT EXISTS orchestration_lease uuid,
  ADD COLUMN IF NOT EXISTS orchestration_due timestamptz,
  ADD COLUMN IF NOT EXISTS automation_lease uuid,
  ADD COLUMN IF NOT EXISTS automation_due timestamptz;

-- Operations tables are written by trusted workers. The role-aware Edge endpoints
-- expose controls. A tenant's membership alone cannot create provider events.
REVOKE ALL ON system_events, automation_rules, automation_runs, automation_logs, notifications FROM PUBLIC, anon, authenticated;
GRANT ALL ON system_events, automation_rules, automation_runs, automation_logs, notifications TO service_role;
DROP POLICY IF EXISTS tenant_isolation ON notifications;
CREATE POLICY "read delivered inbox" ON notifications FOR SELECT TO authenticated
  USING (user_id = auth.uid() AND status = 'DELIVERED' AND delivered_at <= now());
GRANT SELECT ON notifications TO authenticated;

-- Store versioned state, audit and receipt together. In particular the first
-- deferred task exists before its audit references the step's foreign key.
CREATE OR REPLACE FUNCTION commit_flow_transition(instance_payload jsonb, expected_version bigint, transition jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  fid uuid := (instance_payload->>'id')::uuid;
  item jsonb;
  evt jsonb := transition->'event';
  claim jsonb := transition->'lease';
  graph flow_instances;
BEGIN
  PERFORM 1 FROM flow_instances WHERE id = fid FOR UPDATE;
  IF claim IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM flow_step_instances
    WHERE id = (claim->>'stepId')::uuid AND flow_instance_id = fid AND status = 'RUNNING'
      AND lease_owner = claim->>'owner' AND attempt = (claim->>'attempt')::integer
      AND lease_expires_at > clock_timestamp()
  ) THEN RAISE EXCEPTION 'FLOW_LEASE_LOST'; END IF;

  PERFORM persist_flow_instance(instance_payload, expected_version);
  SELECT * INTO STRICT graph FROM flow_instances WHERE id = fid;
  UPDATE flow_step_instances SET lease_owner = NULL, lease_expires_at = NULL
    WHERE flow_instance_id = fid AND lease_owner IS NOT NULL AND status <> 'RUNNING';
  IF graph.workflow_type = 'booking' AND expected_version IS NULL THEN
    UPDATE bookings SET flow_instance_id = fid
      WHERE id = graph.workflow_id::uuid AND tenant_id = graph.tenant_id AND flow_instance_id IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'BOOKING_FLOW_CONFLICT'; END IF;
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(COALESCE(transition->'audit','[]')) LOOP
    INSERT INTO flow_audit_entries(id, flow_instance_id, tenant_id, action, actor, correlation_id,
      causation_id, step_instance_id, details, occurred_at)
    VALUES ((item->>'id')::uuid, fid, graph.tenant_id, item->>'action', item->'actor', graph.correlation_id,
      item->>'causationId', (item->>'stepInstanceId')::uuid, item->'details', (item->>'occurredAt')::timestamptz);
  END LOOP;
  IF evt IS NOT NULL THEN
    INSERT INTO flow_event_receipts(event_id, flow_instance_id, event_type, tenant_id, correlation_id, causation_id, payload)
      VALUES(evt->>'eventId', fid, evt->>'eventType', graph.tenant_id, graph.correlation_id, evt->>'causationId', evt->'payload');
    UPDATE flow_callback_expectations SET status = 'RECEIVED', received_at = now(), received_event_id = evt->>'eventId'
      WHERE flow_instance_id = fid AND status = 'WAITING' AND callback_type = evt->>'eventType';
  END IF;
  RETURN fid;
END $$;

-- Only one lease per graph. Increment the graph version on every lease change
-- so an overlapping event cannot overwrite a running task with stale state.
CREATE OR REPLACE FUNCTION claim_ready_flow_steps(worker_id text, batch_size integer DEFAULT 25)
RETURNS SETOF flow_step_instances LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE candidate record; work flow_step_instances;
BEGIN
  IF NULLIF(worker_id,'') IS NULL THEN RAISE EXCEPTION 'WORKER_REQUIRED'; END IF;
  FOR candidate IN
    SELECT f.id, s.step_id
    FROM flow_instances f
    CROSS JOIN LATERAL (
      SELECT st.id AS step_id FROM flow_step_instances st WHERE st.flow_instance_id = f.id
        AND ((st.status = 'READY' AND COALESCE(st.scheduled_at,now()) <= now())
          OR (st.status = 'RUNNING' AND COALESCE(st.lease_expires_at,now()) <= now()))
      ORDER BY (st.status = 'RUNNING') DESC, st.created_at, st.id LIMIT 1
    ) s
    WHERE f.status IN ('PENDING','READY','WAITING','RUNNING','WAITING_FOR_EVENT','SCHEDULED')
      AND NOT EXISTS (SELECT 1 FROM flow_step_instances busy WHERE busy.flow_instance_id = f.id
        AND busy.status = 'RUNNING' AND busy.lease_expires_at > now())
    ORDER BY f.updated_at LIMIT LEAST(GREATEST(batch_size,1),25) FOR UPDATE OF f SKIP LOCKED
  LOOP
    UPDATE flow_step_instances SET attempt = attempt + CASE WHEN status='RUNNING' THEN 1 ELSE 0 END,
      status = 'RUNNING', lease_owner = worker_id, lease_expires_at = now() + interval '2 minutes',
      heartbeat_at = now(), started_at = COALESCE(started_at,now())
      WHERE id = candidate.step_id RETURNING * INTO work;
    UPDATE flow_instances SET lock_version = lock_version + 1, updated_at = now() WHERE id = candidate.id;
    IF work.attempt > 3 THEN
      PERFORM fail_flow_work(work.id, worker_id, work.attempt, 'LEASE_EXHAUSTED', 3);
    ELSE RETURN NEXT work;
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION fail_flow_work(target_step uuid, worker_id text, expected_attempt integer, failure text, max_attempts integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE work flow_step_instances; graph flow_instances; terminal boolean;
BEGIN
  SELECT f.* INTO graph FROM flow_instances f JOIN flow_step_instances st ON st.flow_instance_id = f.id
    WHERE st.id = target_step FOR UPDATE OF f;
  SELECT * INTO work FROM flow_step_instances WHERE id = target_step AND lease_owner = worker_id
    AND lease_expires_at > clock_timestamp() AND attempt = expected_attempt AND status = 'RUNNING' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'LEASE_LOST'; END IF;
  terminal := failure = 'PERMANENT' OR work.attempt >= LEAST(GREATEST(max_attempts,1),3);
  UPDATE flow_step_instances SET
    status = CASE WHEN terminal THEN 'FAILED' ELSE 'READY' END,
    attempt = work.attempt + CASE WHEN terminal THEN 0 ELSE 1 END,
    failure_type = failure, error_message = failure, retryable = failure <> 'PERMANENT',
    lease_owner = NULL, lease_expires_at = NULL,
    scheduled_at = CASE WHEN terminal THEN NULL ELSE now() + make_interval(secs => 5 * power(2,work.attempt)) END
    WHERE id = target_step;
  UPDATE flow_instances SET lock_version = lock_version+1, updated_at=now(),
    status = CASE WHEN terminal THEN 'FAILED' ELSE status END WHERE id = graph.id;
  INSERT INTO flow_audit_entries(flow_instance_id,tenant_id,action,actor,correlation_id,step_instance_id,details)
    VALUES(graph.id, graph.tenant_id, CASE WHEN terminal THEN 'work.dead_letter' ELSE 'work.retry' END,
      jsonb_build_object('type','SYSTEM','id',worker_id), graph.correlation_id, target_step,
      jsonb_build_object('attempt',work.attempt,'failure',failure));
  IF terminal THEN
    INSERT INTO workflow_dead_letters(tenant_id,flow_instance_id,step_instance_id,failure_class,error_message,attempts)
      VALUES(graph.tenant_id,graph.id,target_step,failure,failure,work.attempt);
    RETURN 'FAILED';
  END IF;
  RETURN 'READY';
END $$;

CREATE OR REPLACE FUNCTION claim_booking_events(batch_size integer)
RETURNS SETOF system_events LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  WITH candidates AS (
    SELECT id FROM system_events
      WHERE event_type IN ('booking.held','payment.succeeded','booking.confirmed','booking.completed',
        'booking.cancelled','booking.expired','booking.disputed','booking.no_show')
        AND orchestration_status IN ('PENDING','RETRYING','PROCESSING')
        AND COALESCE(orchestration_due,created_at) <= now()
      ORDER BY created_at, id LIMIT LEAST(GREATEST(batch_size,1),25) FOR UPDATE SKIP LOCKED
  )
  UPDATE system_events e SET orchestration_status = 'PROCESSING', orchestration_attempts = orchestration_attempts + 1,
    orchestration_lease = gen_random_uuid(), orchestration_due = now() + interval '2 minutes'
  FROM candidates WHERE e.id = candidates.id RETURNING e.*
$$;

CREATE OR REPLACE FUNCTION finish_booking_event(target_event uuid, token uuid, outcome text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE evt system_events; result text;
BEGIN
  SELECT * INTO evt FROM system_events WHERE id = target_event AND orchestration_lease = token
    AND orchestration_due > clock_timestamp() AND orchestration_status = 'PROCESSING' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'LEASE_LOST'; END IF;
  result := CASE WHEN outcome = 'OK' THEN 'PROCESSED'
    WHEN outcome = 'EARLY' AND evt.orchestration_attempts < 30 THEN 'RETRYING'
    WHEN outcome = 'RETRY' AND evt.orchestration_attempts < 3 THEN 'RETRYING'
    ELSE 'DEAD_LETTER' END;
  UPDATE system_events SET orchestration_status = result, orchestration_lease = NULL,
    orchestration_error = NULLIF(outcome,'OK'),
    orchestration_due = CASE WHEN result = 'RETRYING' THEN now() + interval '10 seconds' END
    WHERE id = target_event;
  IF result = 'DEAD_LETTER' THEN
    INSERT INTO workflow_dead_letters(tenant_id,event_id,failure_class,error_message,payload,attempts)
      VALUES(evt.tenant_id,evt.id,'EVENT_DELIVERY',outcome,jsonb_build_object('correlation_id',evt.correlation_id),evt.orchestration_attempts);
  END IF;
  RETURN result;
END $$;

-- Automation delivery has its own lease independent of graph consumption.
CREATE OR REPLACE FUNCTION set_automation_rule_enabled(target_rule uuid, target_actor uuid, enabled boolean)
RETURNS automation_rules LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE rule automation_rules;
BEGIN
  SELECT r.* INTO rule FROM automation_rules r JOIN users u ON u.tenant_id=r.tenant_id
    WHERE r.id=target_rule AND u.id=target_actor AND u.is_active AND u.role IN ('tenant_admin','super_admin')
    FOR UPDATE OF r;
  IF NOT FOUND OR enabled IS NULL THEN RAISE EXCEPTION 'RULE_CONTROL_DENIED'; END IF;
  IF rule.is_active IS DISTINCT FROM enabled THEN
    UPDATE automation_rules SET is_active=enabled WHERE id=target_rule RETURNING * INTO rule;
    INSERT INTO system_events(tenant_id,event_type,payload,source,created_by,entity_type,entity_id)
      VALUES(rule.tenant_id,'automation.rule.changed',jsonb_build_object('id',rule.id,'is_active',enabled),
        'automation',target_actor::text,'automation_rule',rule.id);
  END IF;
  RETURN rule;
END $$;
REVOKE ALL ON FUNCTION set_automation_rule_enabled(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION set_automation_rule_enabled(uuid,uuid,boolean) TO service_role;

CREATE OR REPLACE FUNCTION claim_automation_events(batch_size integer)
RETURNS SETOF system_events LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  WITH candidates AS (
    SELECT id FROM system_events WHERE status IN ('pending','processing')
      AND COALESCE(automation_due,created_at) <= now()
      ORDER BY created_at, id LIMIT LEAST(GREATEST(batch_size,1),50) FOR UPDATE SKIP LOCKED
  )
  UPDATE system_events e SET status = 'processing', automation_lease = gen_random_uuid(),
    automation_due = now() + interval '2 minutes',
    retry_count = e.retry_count + CASE WHEN e.status='processing' THEN 1 ELSE 0 END
  FROM candidates WHERE e.id = candidates.id RETURNING e.*
$$;

-- The only pilot channel is a sandbox in-app inbox. No outbound network side
-- effect. Selection, eligibility, delivery, receipt and retry state commit together.
CREATE INDEX IF NOT EXISTS idx_notification_due ON notifications(next_attempt_at,created_at)
  WHERE status IN ('QUEUED','RETRYING') AND channel = 'in_app';
CREATE OR REPLACE FUNCTION dispatch_sandbox_notifications(batch_size integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  item notifications; book bookings; skip_reason text;
  delivered integer := 0; retries integer := 0; dead integer := 0; skipped integer := 0;
BEGIN
  FOR item IN SELECT * FROM notifications
    WHERE channel = 'in_app' AND status IN ('QUEUED','RETRYING') AND COALESCE(next_attempt_at,created_at) <= now()
    ORDER BY next_attempt_at NULLS FIRST,created_at LIMIT LEAST(GREATEST(batch_size,1),100) FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      skip_reason := NULL;
      IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id=item.user_id AND u.tenant_id=item.tenant_id AND u.is_active)
        THEN RAISE EXCEPTION 'INBOX_UNAVAILABLE'; END IF;
      IF item.payload ? 'booking_id' THEN
        SELECT * INTO book FROM bookings WHERE id=(item.payload->>'booking_id')::uuid AND tenant_id=item.tenant_id;
        IF NOT FOUND OR (item.user_id <> book.client_id AND NOT EXISTS (
          SELECT 1 FROM artisans a WHERE a.id=book.artisan_id AND a.user_id=item.user_id AND a.tenant_id=book.tenant_id
        )) THEN RAISE EXCEPTION 'BOOKING_RECIPIENT_MISMATCH'; END IF;
        IF item.payload->>'kind' IN ('confirmation','reminder') AND book.status::text NOT IN ('confirmed','checked_in','in_progress') THEN
          skip_reason := 'BOOKING_NO_LONGER_ACTIVE';
        ELSIF item.payload->>'kind' = 'reminder' AND (book.starts_at <= now() OR book.starts_at IS DISTINCT FROM (item.payload->>'starts_at')::timestamptz) THEN
          skip_reason := 'REMINDER_STALE';
        ELSIF item.payload->>'kind' = 'review' AND book.status::text <> 'completed' THEN
          skip_reason := 'REVIEW_NOT_DUE';
        END IF;
      END IF;
      IF skip_reason IS NOT NULL THEN
        UPDATE notifications SET status='FAILED',last_error=skip_reason,next_attempt_at=NULL WHERE id=item.id;
        skipped := skipped + 1;
        CONTINUE;
      END IF;
      UPDATE notifications SET status='DELIVERED',delivered_at=now(),provider='sandbox_in_app',
        provider_message_id=id::text,attempts=attempts+1,last_error=NULL,next_attempt_at=NULL WHERE id=item.id;
      INSERT INTO system_events(tenant_id,event_type,payload,source,created_by,dedup_key,correlation_id,causation_id)
        VALUES(item.tenant_id,'notification.delivered',jsonb_build_object('notification_id',item.id,'channel','sandbox_in_app'),
          'notifications','worker','notification.delivered:'||item.id,
          COALESCE((item.payload->>'correlation_id')::uuid,item.id),item.source_event_id::text)
        ON CONFLICT (dedup_key) DO NOTHING;
      delivered := delivered + 1;
    EXCEPTION WHEN OTHERS THEN
      UPDATE notifications SET attempts=attempts+1,last_error='INBOX_DELIVERY_FAILED',
        status=CASE WHEN attempts>=2 THEN 'DEAD_LETTER' ELSE 'RETRYING' END,
        next_attempt_at=CASE WHEN attempts<2 THEN now()+make_interval(secs=>30*power(2,attempts)) END WHERE id=item.id;
      IF item.attempts>=2 THEN
        INSERT INTO workflow_dead_letters(tenant_id,event_id,failure_class,error_message,payload,attempts)
          VALUES(item.tenant_id,item.source_event_id,'NOTIFICATION','INBOX_DELIVERY_FAILED',
            jsonb_build_object('notification_id',item.id,'correlation_id',item.payload->>'correlation_id'),item.attempts+1);
        dead := dead + 1;
      ELSE retries := retries + 1;
      END IF;
    END;
  END LOOP;
  RETURN jsonb_build_object('channel','sandbox_in_app','delivered',delivered,'retrying',retries,'dead',dead,'skipped',skipped);
END $$;

-- Never place payment gateway payloads or redirect URLs in the general event bus.
CREATE OR REPLACE FUNCTION record_payment_projection() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  PERFORM emit_system_event(NEW.tenant_id, TG_ARGV[0],
    jsonb_build_object('id',NEW.id,'booking_id',NEW.booking_id,'status',NEW.status,'purpose',NEW.purpose),
    'payments','system','payment',NEW.id);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS record_payment_created_event ON payments;
CREATE TRIGGER record_payment_created_event AFTER INSERT ON payments FOR EACH ROW
  EXECUTE FUNCTION record_payment_projection('payment_created');
DROP TRIGGER IF EXISTS record_payment_successful_event ON payments;
CREATE TRIGGER record_payment_successful_event AFTER UPDATE OF status ON payments
  FOR EACH ROW WHEN (NEW.status='successful' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION record_payment_projection('payment.succeeded');

CREATE OR REPLACE FUNCTION request_agent_action(
  target_recommendation_id uuid, target_tenant_id uuid, target_action text, target_actor_id uuid,
  target_correlation_id uuid, request_key text
) RETURNS agent_action_requests LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE risk text; result agent_action_requests;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id=target_actor_id AND role='super_admin')
    OR (target_recommendation_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM agent_recommendations WHERE id=target_recommendation_id AND tenant_id IS NOT DISTINCT FROM target_tenant_id
    )) THEN RAISE EXCEPTION 'AGENT_REQUEST_DENIED'; END IF;
  risk := CASE
    WHEN target_action IN ('incident.summarize','payment.explain','booking.summarize') THEN 'AUTO_EXECUTE'
    WHEN target_action IN ('refund.issue','settlement.override','subsidy.major','dispute.resolve','provider.suspend',
      'financial.adjust','settlement.retry','customer.credit','recovery.offer') THEN 'HUMAN_APPROVAL_REQUIRED'
    WHEN target_action='fee_policy.recommend' THEN 'POLICY_GATED'
    ELSE 'FORBIDDEN' END;
  INSERT INTO agent_action_requests(recommendation_id,tenant_id,action_type,risk_class,policy_decision,
    approval_state,requested_by,correlation_id,status,idempotency_key)
    VALUES(target_recommendation_id,target_tenant_id,target_action,risk,
      CASE WHEN risk='FORBIDDEN' THEN 'DENY' WHEN risk='AUTO_EXECUTE' THEN 'ALLOW' ELSE 'REVIEW' END,
      CASE WHEN risk='FORBIDDEN' THEN 'REJECTED' WHEN risk='AUTO_EXECUTE' THEN 'NOT_REQUIRED' ELSE 'PENDING' END,
      target_actor_id,target_correlation_id,CASE WHEN risk='FORBIDDEN' THEN 'REJECTED' ELSE 'REQUESTED' END,request_key)
    ON CONFLICT (idempotency_key) DO NOTHING;
  SELECT * INTO STRICT result FROM agent_action_requests WHERE idempotency_key=request_key AND action_type=target_action
    AND requested_by=target_actor_id AND tenant_id IS NOT DISTINCT FROM target_tenant_id
    AND recommendation_id IS NOT DISTINCT FROM target_recommendation_id;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION commit_flow_transition(jsonb,bigint,jsonb), claim_ready_flow_steps(text,integer),
  fail_flow_work(uuid,text,integer,text,integer), claim_booking_events(integer), finish_booking_event(uuid,uuid,text),
  claim_automation_events(integer), dispatch_sandbox_notifications(integer),
  request_agent_action(uuid,uuid,text,uuid,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION commit_flow_transition(jsonb,bigint,jsonb), claim_ready_flow_steps(text,integer),
  fail_flow_work(uuid,text,integer,text,integer), claim_booking_events(integer), finish_booking_event(uuid,uuid,text),
  claim_automation_events(integer), dispatch_sandbox_notifications(integer),
  request_agent_action(uuid,uuid,text,uuid,uuid,text) TO service_role;

-- Exhaustion creates an operator-visible incident in the same transaction.
CREATE OR REPLACE FUNCTION record_execution_incident() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE trace uuid;
BEGIN
  SELECT correlation_id INTO trace FROM flow_instances WHERE id = NEW.flow_instance_id;
  IF trace IS NULL THEN SELECT correlation_id INTO trace FROM system_events WHERE id = NEW.event_id; END IF;
  INSERT INTO incident_evidence(incident_type,severity,correlation_id,evidence,runbook_key)
    VALUES('WORKER_RECOVERY','HIGH',COALESCE(trace,NEW.id),
      jsonb_build_object('dead_letter_id',NEW.id,'class',NEW.failure_class,'attempts',NEW.attempts),'R2_R8_INCIDENT_RECOVERY');
  RETURN NEW;
END $$;
CREATE TRIGGER execution_incident AFTER INSERT ON workflow_dead_letters
  FOR EACH ROW EXECUTE FUNCTION record_execution_incident();

CREATE OR REPLACE FUNCTION record_automation_failure() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO workflow_dead_letters(tenant_id,event_id,failure_class,error_message,attempts)
    VALUES(NEW.tenant_id,NEW.id,'AUTOMATION','AUTOMATION_EXHAUSTED',NEW.retry_count);
  RETURN NEW;
END $$;
CREATE TRIGGER automation_exhausted AFTER UPDATE OF status ON system_events
  FOR EACH ROW WHEN (NEW.status='failed' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION record_automation_failure();

-- Recovery requeues only the failed item; it never edits a booking or payment.
CREATE OR REPLACE FUNCTION recover_execution_failure(target_letter uuid, target_actor uuid, reason text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE letter workflow_dead_letters; trace uuid;
BEGIN
  IF NULLIF(btrim(reason),'') IS NULL OR length(reason)>300 OR NOT EXISTS (
    SELECT 1 FROM users WHERE id=target_actor AND role='super_admin' AND is_active
  ) THEN RAISE EXCEPTION 'OPERATOR_AND_REASON_REQUIRED'; END IF;
  SELECT * INTO STRICT letter FROM workflow_dead_letters WHERE id=target_letter FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id=target_actor AND tenant_id=letter.tenant_id)
    THEN RAISE EXCEPTION 'RECOVERY_TENANT_DENIED'; END IF;
  IF letter.status <> 'OPEN' THEN RETURN letter.status; END IF;
  SELECT correlation_id INTO trace FROM incident_evidence WHERE evidence->>'dead_letter_id'=target_letter::text LIMIT 1;
  IF letter.failure_class='NOTIFICATION' THEN
    UPDATE notifications SET status='RETRYING',attempts=0,next_attempt_at=now(),last_error=NULL
      WHERE id=(letter.payload->>'notification_id')::uuid AND tenant_id=letter.tenant_id AND status='DEAD_LETTER';
  ELSIF letter.failure_class='AUTOMATION' THEN
    UPDATE system_events SET status='pending',retry_count=0,automation_due=now(),automation_lease=NULL,
      processed_at=NULL,error_message=NULL WHERE id=letter.event_id AND status='failed';
  ELSIF letter.failure_class='EVENT_DELIVERY' THEN
    UPDATE system_events SET orchestration_status='RETRYING',orchestration_due=now(),orchestration_attempts=0,
      orchestration_lease=NULL,orchestration_error=NULL WHERE id=letter.event_id AND orchestration_status='DEAD_LETTER';
  ELSIF letter.step_instance_id IS NOT NULL AND letter.failure_class <> 'PERMANENT' THEN
    UPDATE flow_instances SET status='WAITING',lock_version=lock_version+1,updated_at=now()
      WHERE id=letter.flow_instance_id AND status='FAILED';
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE_FLOW_RECOVERY'; END IF;
    UPDATE flow_step_instances SET status='READY',attempt=1,scheduled_at=now(),failure_type=NULL,error_message=NULL
      WHERE id=letter.step_instance_id AND flow_instance_id=letter.flow_instance_id AND status='FAILED' AND retryable;
  ELSE RAISE EXCEPTION 'REPAIR_REQUIRED';
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'STALE_RECOVERY'; END IF;
  UPDATE workflow_dead_letters SET status='REPLAYING' WHERE id=target_letter;
  INSERT INTO operator_commands(tenant_id,actor_id,actor_role,command_type,resource_type,resource_id,reason_code,
      correlation_id,before_state,after_state,status,idempotency_key)
    VALUES(letter.tenant_id,target_actor,'super_admin','WORKFLOW_RECOVER','workflow_dead_letter',target_letter,reason,
      COALESCE(trace,target_letter),'{"status":"OPEN"}','{"status":"REPLAYING"}','EXECUTED','requeue:'||target_letter);
  RETURN 'REPLAYING';
END $$;

-- Resolve only after the original effect commits. A failed replay produces a
-- fresh incident and leaves its predecessor linked to the unsuccessful attempt.
CREATE OR REPLACE FUNCTION finish_execution_replay() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE category text; replay workflow_dead_letters;
BEGIN
  category := CASE WHEN TG_TABLE_NAME='notifications' THEN 'NOTIFICATION'
    WHEN TG_TABLE_NAME='flow_step_instances' THEN 'STEP'
    WHEN TG_ARGV[0]='graph' THEN 'EVENT_DELIVERY' ELSE 'AUTOMATION' END;
  FOR replay IN SELECT * FROM workflow_dead_letters WHERE status='REPLAYING' AND (
    (category='STEP' AND step_instance_id=NEW.id) OR
    (category='NOTIFICATION' AND failure_class=category AND payload->>'notification_id'=NEW.id::text) OR
    (category IN ('AUTOMATION','EVENT_DELIVERY') AND failure_class=category AND event_id=NEW.id)
  ) FOR UPDATE LOOP
    UPDATE workflow_dead_letters SET status='RESOLVED',resolved_at=now() WHERE id=replay.id;
    UPDATE incident_evidence SET state='RESOLVED',resolved_at=now() WHERE evidence->>'dead_letter_id'=replay.id::text;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER notification_replayed AFTER UPDATE OF status ON notifications
  FOR EACH ROW WHEN (NEW.status='DELIVERED' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION finish_execution_replay();
CREATE TRIGGER step_replayed AFTER UPDATE OF status ON flow_step_instances
  FOR EACH ROW WHEN (NEW.status='COMPLETED' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION finish_execution_replay();
CREATE TRIGGER event_replayed AFTER UPDATE OF orchestration_status ON system_events
  FOR EACH ROW WHEN (NEW.orchestration_status='PROCESSED' AND OLD.orchestration_status IS DISTINCT FROM NEW.orchestration_status)
  EXECUTE FUNCTION finish_execution_replay('graph');
CREATE TRIGGER automation_replayed AFTER UPDATE OF status ON system_events
  FOR EACH ROW WHEN (NEW.status='processed' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION finish_execution_replay('rules');
REVOKE ALL ON FUNCTION recover_execution_failure(uuid,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION recover_execution_failure(uuid,uuid,text) TO service_role;

INSERT INTO runtime_schema_versions(version) VALUES ('20261221030000_execution_recovery') ON CONFLICT DO NOTHING;

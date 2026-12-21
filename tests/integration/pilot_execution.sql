-- Synthetic local fixture. No provider call, all state rolls back.
BEGIN;
-- Isolate pre-existing race fixtures for this transaction only.
UPDATE system_events SET automation_due=now()+interval '1 day', orchestration_due=now()+interval '1 day';
DO $$
DECLARE
  tid uuid; second_tid uuid; customer uuid; operator_id uuid; trace uuid := gen_random_uuid();
  flow_id uuid := gen_random_uuid(); task_id uuid := gen_random_uuid(); evt_id uuid := gen_random_uuid();
  current_graph jsonb; pending jsonb; expected bigint; task flow_step_instances;
  first_delivery system_events; second_delivery system_events; dl uuid; outcome text;
  msg uuid; invalid_msg uuid; evidence jsonb; rule_id uuid; other_admin uuid;
BEGIN
  IF has_function_privilege('authenticated','dispatch_sandbox_notifications(integer)','EXECUTE')
    OR has_function_privilege('anon','commit_flow_transition(jsonb,bigint,jsonb)','EXECUTE')
    OR has_table_privilege('authenticated','system_events','INSERT') THEN RAISE EXCEPTION 'UNTRUSTED_WORKER'; END IF;
  INSERT INTO tenants(name,slug) VALUES ('Inbox','inbox-'||gen_random_uuid()) RETURNING id INTO tid;
  INSERT INTO tenants(name,slug) VALUES ('Second','second-'||gen_random_uuid()) RETURNING id INTO second_tid;
  INSERT INTO users(tenant_id,auth_uid,phone,role) VALUES(tid,gen_random_uuid(),'00000000066','client') RETURNING id INTO customer;
  INSERT INTO users(tenant_id,auth_uid,phone,role) VALUES(tid,gen_random_uuid(),'00000000067','super_admin') RETURNING id INTO operator_id;
  INSERT INTO flow_definitions(flow_key,version,name,definition) VALUES('pilot.test',1,'Pilot test','{}');
  current_graph := jsonb_build_object('id',flow_id,'flowKey','pilot.test','flowVersion',1,'workflowType','test',
    'workflowId','synthetic','tenantId',tid,'actor','{}'::jsonb,'correlationId',trace,'version',2,'status','WAITING',
    'createdAt',now(),'updatedAt',now(),'steps',jsonb_build_array(jsonb_build_object('id',task_id,'nodeId','notify_customer',
      'attempt',1,'idempotencyKey','test:'||task_id,'status','READY')));
  pending := jsonb_build_object('audit',jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),
    'action','work.deferred','actor','{}'::jsonb,'details','{}'::jsonb,'stepInstanceId',task_id,'occurredAt',now())));
  PERFORM commit_flow_transition(current_graph,NULL,pending);
  IF NOT EXISTS(SELECT 1 FROM flow_audit_entries WHERE flow_instance_id=flow_id AND step_instance_id=task_id) THEN
    RAISE EXCEPTION 'AUDIT_MISSING'; END IF;
  SELECT * INTO STRICT task FROM claim_ready_flow_steps('first',1);
  IF EXISTS(SELECT FROM claim_ready_flow_steps('parallel',1)) THEN RAISE EXCEPTION 'CONCURRENT_CLAIM'; END IF;
  UPDATE flow_step_instances SET lease_expires_at=now()-interval '1 second' WHERE id=task_id;
  SELECT * INTO STRICT task FROM claim_ready_flow_steps('replacement',1);
  IF task.attempt<>2 OR task.lease_owner<>'replacement' THEN RAISE EXCEPTION 'ORPHANED_STEP'; END IF;
  IF fail_flow_work(task_id,'first',1,'DEPENDENCY_FAILURE',3)<>'LEASE_LOST' THEN RAISE EXCEPTION 'LOST_LEASE_WROTE'; END IF;
  IF fail_flow_work(task_id,'replacement',2,'DEPENDENCY_FAILURE',3)<>'READY' THEN RAISE EXCEPTION 'RETRY_NOT_READY'; END IF;
  IF EXISTS(SELECT FROM claim_ready_flow_steps('early',1)) THEN RAISE EXCEPTION 'BACKOFF_SKIPPED'; END IF;
  UPDATE flow_step_instances SET scheduled_at=now() WHERE id=task_id;
  SELECT * INTO STRICT task FROM claim_ready_flow_steps('final',1);
  IF fail_flow_work(task_id,'final',3,'DEPENDENCY_FAILURE',3)<>'FAILED' THEN RAISE EXCEPTION 'EXHAUSTION_IGNORED'; END IF;
  SELECT id INTO STRICT dl FROM workflow_dead_letters WHERE step_instance_id=task_id;
  IF NOT EXISTS(SELECT FROM incident_evidence WHERE correlation_id=trace AND state='OPEN') THEN RAISE EXCEPTION 'MISSING_ESCALATION'; END IF;
  BEGIN
    PERFORM recover_execution_failure(dl,customer,'Rejected');
    RAISE EXCEPTION 'UNAUTHORIZED_REPLAY';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'OPERATOR_AND_REASON_REQUIRED' THEN RAISE; END IF; END;
  PERFORM recover_execution_failure(dl,operator_id,'Sandbox dependency restored');
  PERFORM recover_execution_failure(dl,operator_id,'Duplicate replay');
  IF (SELECT count(*) FROM operator_commands WHERE resource_id=dl)<>1 THEN RAISE EXCEPTION 'DUPLICATE_REPLAY'; END IF;
  SELECT * INTO STRICT task FROM claim_ready_flow_steps('replay',1);
  SELECT lock_version INTO expected FROM flow_instances WHERE id=flow_id;
  current_graph := jsonb_set(jsonb_set(current_graph,'{steps,0,status}','"COMPLETED"'),'{version}',to_jsonb(expected+1));
  pending := jsonb_build_object('lease',jsonb_build_object('stepId',task_id,'owner','replay','attempt',task.attempt),
    'event',jsonb_build_object('eventId',evt_id,'eventType','booking.confirmed','payload','{}'::jsonb));
  BEGIN
    PERFORM commit_flow_transition(current_graph,expected-1,pending);
    RAISE EXCEPTION 'STALE_VERSION_ACCEPTED';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  IF EXISTS(SELECT FROM flow_event_receipts WHERE event_id=evt_id::text) THEN RAISE EXCEPTION 'ORPHAN_RECEIPT'; END IF;
  BEGIN
    PERFORM commit_flow_transition(current_graph,expected,jsonb_set(pending,'{lease,owner}','"stale-worker"'));
    RAISE EXCEPTION 'STALE_OWNER_WROTE';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'FLOW_LEASE_LOST' THEN RAISE; END IF; END;
  IF (SELECT lock_version FROM flow_instances WHERE id=flow_id)<>expected
    OR EXISTS(SELECT FROM flow_event_receipts WHERE event_id=evt_id::text)
    THEN RAISE EXCEPTION 'FAILED_COMMIT_MUTATED_GRAPH'; END IF;
  PERFORM commit_flow_transition(current_graph,expected,pending);
  IF NOT EXISTS(SELECT FROM flow_event_receipts WHERE event_id=evt_id::text) OR
    NOT EXISTS(SELECT FROM workflow_dead_letters WHERE id=dl AND status='RESOLVED') OR
    NOT EXISTS(SELECT FROM incident_evidence WHERE correlation_id=trace AND state='RESOLVED') THEN RAISE EXCEPTION 'REPLAY_INCOMPLETE'; END IF;

  INSERT INTO system_events(id,tenant_id,event_type,payload,source,created_by,correlation_id)
    VALUES(evt_id,tid,'booking.completed','{}','test','test',trace);
  SELECT * INTO STRICT first_delivery FROM claim_booking_events(1);
  UPDATE system_events SET orchestration_due=now()-interval '1 second' WHERE id=evt_id;
  SELECT * INTO STRICT second_delivery FROM claim_booking_events(1);
  IF finish_booking_event(evt_id,first_delivery.orchestration_lease,'OK')<>'LEASE_LOST' THEN RAISE EXCEPTION 'STALE_EVENT'; END IF;
  IF finish_booking_event(evt_id,second_delivery.orchestration_lease,'EARLY')<>'RETRYING' THEN RAISE EXCEPTION 'EARLY_RECEIPT'; END IF;
  UPDATE system_events SET orchestration_due=now() WHERE id=evt_id;
  SELECT * INTO STRICT second_delivery FROM claim_booking_events(1);
  IF finish_booking_event(evt_id,second_delivery.orchestration_lease,'OK')<>'PROCESSED' THEN RAISE EXCEPTION 'EVENT_RECOVERY'; END IF;
  SELECT * INTO STRICT first_delivery FROM claim_automation_events(1) WHERE id=evt_id;
  UPDATE system_events SET automation_due=now()-interval '1 second' WHERE id=evt_id;
  SELECT * INTO STRICT second_delivery FROM claim_automation_events(1) WHERE id=evt_id;
  IF first_delivery.automation_lease=second_delivery.automation_lease OR second_delivery.retry_count<>1 THEN RAISE EXCEPTION 'ORPHANED_RULE'; END IF;
  INSERT INTO users(tenant_id,auth_uid,phone,role) VALUES(second_tid,gen_random_uuid(),'00000000068','tenant_admin') RETURNING id INTO other_admin;
  INSERT INTO automation_rules(tenant_id,name,trigger_event) VALUES(tid,'Inbox','service.published') RETURNING id INTO rule_id;
  BEGIN
    PERFORM set_automation_rule_enabled(rule_id,other_admin,false);
    RAISE EXCEPTION 'WRONG_TENANT_DISABLED_RULE';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'RULE_CONTROL_DENIED' THEN RAISE; END IF; END;
  PERFORM set_automation_rule_enabled(rule_id,operator_id,false);
  PERFORM set_automation_rule_enabled(rule_id,operator_id,false);
  IF (SELECT count(*) FROM system_events WHERE event_type='automation.rule.changed' AND entity_id=rule_id)<>1 THEN
    RAISE EXCEPTION 'RULE_CHANGE_AUDIT_MISMATCH'; END IF;
  UPDATE system_events SET status='failed' WHERE id=evt_id;
  SELECT id INTO STRICT dl FROM workflow_dead_letters WHERE event_id=evt_id AND failure_class='AUTOMATION';
  PERFORM recover_execution_failure(dl,operator_id,'Synthetic recovery');
  UPDATE system_events SET status='processed' WHERE id=evt_id;
  IF NOT EXISTS(SELECT FROM workflow_dead_letters WHERE id=dl AND status='RESOLVED') THEN RAISE EXCEPTION 'RULE_REPLAY_UNRESOLVED'; END IF;
  INSERT INTO notifications(tenant_id,user_id,channel,title,body,next_attempt_at,idempotency_key)
    VALUES(tid,customer,'in_app','Test','Synthetic',now()+interval '1 day','msg-test') RETURNING id INTO msg;
  PERFORM dispatch_sandbox_notifications(10);
  IF EXISTS(SELECT FROM notifications WHERE id=msg AND delivered_at IS NOT NULL) THEN RAISE EXCEPTION 'EARLY_DELIVERY'; END IF;
  UPDATE notifications SET next_attempt_at=now() WHERE id=msg;
  PERFORM dispatch_sandbox_notifications(10);
  PERFORM dispatch_sandbox_notifications(10);
  IF NOT EXISTS(SELECT FROM notifications WHERE id=msg AND status='DELIVERED' AND attempts=1) OR
    (SELECT count(*) FROM system_events WHERE dedup_key='notification.delivered:'||msg)<>1 THEN RAISE EXCEPTION 'DUPLICATE_INBOX'; END IF;
  INSERT INTO notifications(tenant_id,user_id,channel,title,body,idempotency_key)
    VALUES(second_tid,customer,'in_app','Test','Invalid tenant','invalid-msg') RETURNING id INTO invalid_msg;
  FOR idx IN 1..3 LOOP
    UPDATE notifications SET next_attempt_at=now() WHERE id=invalid_msg;
    evidence := dispatch_sandbox_notifications(10);
  END LOOP;
  IF NOT EXISTS(SELECT FROM notifications WHERE id=invalid_msg AND status='DEAD_LETTER' AND delivered_at IS NULL)
    OR (evidence->>'dead')::integer<>1 THEN RAISE EXCEPTION 'INBOX_TENANT_BOUNDARY'; END IF;
  -- A provider outage represented by an inactive inbox must be recoverable.
  UPDATE users SET is_active=false WHERE id=customer;
  INSERT INTO notifications(tenant_id,user_id,channel,title,body,idempotency_key)
    VALUES(tid,customer,'in_app','Retry','Inactive account','inactive-msg') RETURNING id INTO msg;
  FOR idx IN 1..3 LOOP
    UPDATE notifications SET next_attempt_at=now() WHERE id=msg;
    evidence:=dispatch_sandbox_notifications(10);
    IF idx<3 THEN
      IF (evidence->>'retrying')::integer<>1 OR NOT EXISTS(SELECT FROM notifications WHERE id=msg
        AND attempts=idx AND next_attempt_at>now() AND status='RETRYING') THEN RAISE EXCEPTION 'RETRY_NOT_SCHEDULED'; END IF;
      PERFORM dispatch_sandbox_notifications(10);
      IF (SELECT attempts FROM notifications WHERE id=msg)<>idx THEN RAISE EXCEPTION 'INBOX_BACKOFF_SKIPPED'; END IF;
    END IF;
  END LOOP;
  SELECT id INTO STRICT dl FROM workflow_dead_letters WHERE payload->>'notification_id'=msg::text AND status='OPEN';
  UPDATE users SET is_active=true WHERE id=customer;
  PERFORM recover_execution_failure(dl,operator_id,'Inbox restored');
  IF NOT EXISTS(SELECT FROM workflow_dead_letters WHERE id=dl AND status='REPLAYING')
    OR NOT EXISTS(SELECT FROM incident_evidence ie WHERE ie.evidence->>'dead_letter_id'=dl::text AND state='OPEN')
    THEN RAISE EXCEPTION 'PREMATURE_REPLAY_SUCCESS'; END IF;
  PERFORM dispatch_sandbox_notifications(10);
  PERFORM dispatch_sandbox_notifications(10);
  IF NOT EXISTS(SELECT FROM workflow_dead_letters WHERE id=dl AND status='RESOLVED')
    OR NOT EXISTS(SELECT FROM notifications WHERE id=msg AND status='DELIVERED' AND attempts=1)
    OR (SELECT count(*) FROM system_events WHERE dedup_key='notification.delivered:'||msg)<>1
    THEN RAISE EXCEPTION 'INBOX_REPLAY_INCOMPLETE'; END IF;

  -- Simulate a dependency failing three times, then a repaired booking event.
  INSERT INTO system_events(tenant_id,event_type,payload,source,created_by,correlation_id)
    VALUES(tid,'booking.confirmed','{}','test','test',trace) RETURNING id INTO evt_id;
  FOR idx IN 1..3 LOOP
    UPDATE system_events SET orchestration_due=now() WHERE id=evt_id;
    SELECT * INTO STRICT first_delivery FROM claim_booking_events(1);
    outcome:=finish_booking_event(evt_id,first_delivery.orchestration_lease,'RETRY');
    IF outcome IS DISTINCT FROM (CASE WHEN idx<3 THEN 'RETRYING' ELSE 'DEAD_LETTER' END)
      THEN RAISE EXCEPTION 'EVENT_ATTEMPT_BUDGET'; END IF;
    IF EXISTS(SELECT FROM claim_booking_events(1)) THEN RAISE EXCEPTION 'EVENT_RETRY_TOO_EARLY'; END IF;
  END LOOP;
  SELECT id INTO STRICT dl FROM workflow_dead_letters WHERE event_id=evt_id AND failure_class='EVENT_DELIVERY' AND attempts=3;
  IF finish_booking_event(evt_id,first_delivery.orchestration_lease,'OK')<>'LEASE_LOST' THEN RAISE EXCEPTION 'STALE_EVENT_SUCCEEDED'; END IF;
  PERFORM recover_execution_failure(dl,operator_id,'Event dependency restored');
  SELECT * INTO STRICT second_delivery FROM claim_booking_events(1);
  IF second_delivery.orchestration_attempts<>1 OR second_delivery.orchestration_lease=first_delivery.orchestration_lease
    THEN RAISE EXCEPTION 'EVENT_REPLAY_LEASE'; END IF;
  PERFORM finish_booking_event(evt_id,second_delivery.orchestration_lease,'OK');
  IF NOT EXISTS(SELECT FROM workflow_dead_letters WHERE id=dl AND status='RESOLVED')
    OR NOT EXISTS(SELECT FROM incident_evidence ie WHERE ie.evidence->>'dead_letter_id'=dl::text AND state='RESOLVED')
    THEN RAISE EXCEPTION 'RECOVERED_EVENT_LEFT_INCIDENT'; END IF;

  -- A worker that repeatedly dies without reporting a failure must not run forever.
  flow_id:=gen_random_uuid();
  task_id:=gen_random_uuid();
  current_graph:=current_graph||jsonb_build_object('id',flow_id,'workflowId','crashes','version',2,
    'steps',jsonb_build_array(jsonb_build_object('id',task_id,'nodeId','notify_provider',
      'attempt',1,'idempotencyKey','test:'||task_id,'status','READY')));
  PERFORM commit_flow_transition(current_graph,NULL,'{}');
  FOR idx IN 1..3 LOOP
    SELECT * INTO STRICT task FROM claim_ready_flow_steps('crash-'||idx,1);
    IF task.attempt<>idx OR task.id<>task_id THEN RAISE EXCEPTION 'CRASH_ATTEMPT_COUNTER'; END IF;
    UPDATE flow_step_instances SET lease_expires_at=now()-interval '1 minute' WHERE id=task_id;
  END LOOP;
  IF EXISTS(SELECT FROM claim_ready_flow_steps('exhausted',1)) THEN RAISE EXCEPTION 'CRASH_BUDGET_IGNORED'; END IF;
  IF NOT EXISTS(SELECT FROM workflow_dead_letters WHERE step_instance_id=task_id AND failure_class='LEASE_EXHAUSTED')
    OR NOT EXISTS(SELECT FROM flow_instances WHERE id=flow_id AND status='FAILED')
    THEN RAISE EXCEPTION 'CRASH_EXHAUSTION_NOT_ESCALATED'; END IF;
  IF (request_agent_action(NULL,tid,'unknown',operator_id,trace,'unknown-example')).risk_class<>'FORBIDDEN' THEN
    RAISE EXCEPTION 'UNCLASSIFIED_AGENT_ACTION'; END IF;
END $$;
ROLLBACK;

-- Legacy completion trigger passed json to an event API that accepts jsonb.
-- The unique outbox key also serializes two simultaneous first completions.
CREATE OR REPLACE FUNCTION record_first_booking_completed()
RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  IF NEW.status='completed' AND NEW.status IS DISTINCT FROM OLD.status AND NOT EXISTS (
    SELECT 1 FROM bookings
    WHERE artisan_id=NEW.artisan_id AND status='completed' AND id<>NEW.id
  ) THEN
    INSERT INTO system_events(tenant_id,event_type,payload,source,created_by,entity_type,entity_id,status,dedup_key)
    VALUES(NEW.tenant_id,'first_booking_completed',to_jsonb(NEW),TG_TABLE_NAME,
      coalesce(auth.jwt()->>'sub','system'),'booking',NEW.id,'pending',
      'first_booking_completed:artisan:'||NEW.artisan_id)
    ON CONFLICT (dedup_key) DO NOTHING;
  END IF;
  RETURN NEW;
END $$;

-- Only the edge functions and the protected worker issue writes. Deny direct
-- mutations even if the host grants schema-wide access by default.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON bookings, booking_slots, payments,
  reviews, services, users, artisans, availability_windows, businesses,
  financial_ledger_entries, refunds, settlements, quote_snapshots, gratuities
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON bookings, payments TO authenticated;
GRANT SELECT (id, user_id) ON artisans TO authenticated;
REVOKE EXECUTE ON FUNCTION mark_booking_paid(uuid), mark_booking_confirmed(uuid),
  emit_system_event(uuid,text,jsonb,text,text,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION emit_system_event(uuid,text,jsonb,text,text,text,uuid) TO service_role;

INSERT INTO runtime_schema_versions(version) VALUES ('20261221213812_certification_invariants') ON CONFLICT DO NOTHING;

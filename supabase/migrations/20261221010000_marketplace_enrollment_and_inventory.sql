-- Invitation-only Lagos sandbox. No accounts, invitations, or provider inventory are seeded.
CREATE TABLE IF NOT EXISTS pilot_invitations (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone text NOT NULL CHECK (phone ~ '^[+]234[0-9]{10}$'),
  role user_role NOT NULL CHECK (role IN ('artisan', 'client')),
  expires_at timestamptz NOT NULL,
  accepted_by uuid REFERENCES users(id),
  accepted_at timestamptz,
  PRIMARY KEY (tenant_id, phone)
);

CREATE TABLE IF NOT EXISTS marketplace_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS marketplace_sessions_user ON marketplace_sessions(user_id);
ALTER TABLE pilot_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketplace_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_otps ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pilot_invitations, marketplace_sessions, auth_otps FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON pilot_invitations, marketplace_sessions, auth_otps TO service_role;
ALTER TABLE auth_otps ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION issue_pilot_otp(target_phone text, target_purpose text, code_digest text)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE issued uuid;
BEGIN
  IF target_purpose NOT IN ('login','signup') OR target_phone !~ '^[+]234[0-9]{10}$' THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtext(target_phone));
  IF EXISTS (SELECT 1 FROM auth_otps WHERE phone = target_phone AND created_at > now() - interval '1 minute')
    OR (SELECT count(*) FROM auth_otps WHERE phone = target_phone AND created_at > now() - interval '1 hour') >= 5
    THEN RETURN NULL; END IF;
  UPDATE auth_otps SET is_used = true WHERE phone = target_phone AND NOT is_used;
  INSERT INTO auth_otps(phone, purpose, code, expires_at) VALUES (target_phone, target_purpose, code_digest, now() + interval '10 minutes')
    RETURNING id INTO issued;
  RETURN issued;
END;
$$;

CREATE OR REPLACE FUNCTION consume_pilot_otp(target_phone text, target_purpose text, code_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE challenge auth_otps;
BEGIN
  SELECT * INTO challenge FROM auth_otps WHERE phone = target_phone AND purpose = target_purpose
    AND NOT is_used AND expires_at > now() AND attempts < 5 ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND OR code_digest IS NULL THEN RETURN false; END IF;
  UPDATE auth_otps SET attempts = attempts + 1, is_used = code = code_digest OR attempts >= 4 WHERE id = challenge.id;
  RETURN challenge.code = code_digest;
END;
$$;

CREATE OR REPLACE FUNCTION accept_pilot_invite(target_tenant uuid, target_phone text, target_name text, target_email text)
RETURNS users LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE invitation pilot_invitations; account users; business_id_for_owner uuid;
BEGIN
  SELECT * INTO invitation FROM pilot_invitations WHERE tenant_id = target_tenant AND phone = target_phone
    AND accepted_at IS NULL AND expires_at > now() FOR UPDATE;
  IF NOT FOUND OR EXISTS(SELECT 1 FROM users WHERE phone = target_phone AND tenant_id = target_tenant)
    THEN RAISE EXCEPTION 'INVITATION_UNAVAILABLE'; END IF;
  INSERT INTO users(tenant_id, auth_uid, role, phone, full_name, email)
    VALUES (invitation.tenant_id, gen_random_uuid(), invitation.role, invitation.phone, target_name, target_email)
    RETURNING * INTO account;
  IF account.role='client' THEN
    INSERT INTO customer_profiles(tenant_id,user_id,full_name) VALUES (target_tenant,account.id,account.full_name);
  ELSE
    INSERT INTO businesses(tenant_id,owner_user_id,name,category,business_type,is_active,lifecycle_status,booking_policy,payment_policy)
      VALUES(target_tenant,account.id,account.full_name,'','SOLO',false,'SETUP_IN_PROGRESS',
        '{"hold_minutes":5}', '{"version":"ng-pilot-v1","deposit_percent":30}')
      RETURNING id INTO business_id_for_owner;
    INSERT INTO artisans(tenant_id,user_id,business_id,business_name,category,profile_media)
      VALUES(target_tenant,account.id,business_id_for_owner,account.full_name,'','[]');
  END IF;
  UPDATE pilot_invitations SET accepted_by = account.id, accepted_at = now()
    WHERE tenant_id = target_tenant AND phone = target_phone;
  INSERT INTO system_events(tenant_id, event_type, payload, source, created_by, entity_type, entity_id, dedup_key)
    VALUES (target_tenant, 'account.enrolled', jsonb_build_object('role',account.role), 'auth', account.id::text,
      'user', account.id, 'enrolled:' || account.id);
  RETURN account;
END;
$$;

REVOKE EXECUTE ON FUNCTION issue_pilot_otp(text,text,text), consume_pilot_otp(text,text,text),
  accept_pilot_invite(uuid,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION issue_pilot_otp(text,text,text), consume_pilot_otp(text,text,text),
  accept_pilot_invite(uuid,text,text,text) TO service_role;

-- The application uses server-verified principals. Keep write access to enrollment,
-- verification and inventory on the service side even under older permissive policies.
REVOKE INSERT, UPDATE, DELETE ON users, artisans, artisan_verifications, services, availability_windows, booking_slots,
  businesses, customer_profiles FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON users, artisans, artisan_verifications, services, availability_windows, booking_slots,
  businesses, customer_profiles TO service_role;
GRANT SELECT, INSERT ON system_events TO service_role;
GRANT SELECT ON tenants TO service_role;
ALTER TABLE artisan_verifications ENABLE ROW LEVEL SECURITY;
REVOKE SELECT ON artisan_verifications FROM anon, authenticated;

-- The original trigger's local artisan_id shadowed the column of the same name.
CREATE OR REPLACE FUNCTION update_artisan_profile_score()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
DECLARE provider uuid;
BEGIN
  IF TG_TABLE_NAME = 'artisans' THEN
    NEW.profile_score := (CASE WHEN coalesce(NEW.profile_photo_url, '') <> '' THEN 25 ELSE 0 END)
      + (CASE WHEN jsonb_typeof(NEW.profile_media) = 'array' THEN CASE WHEN jsonb_array_length(NEW.profile_media) > 0 THEN 25 ELSE 0 END ELSE 0 END)
      + (CASE WHEN EXISTS (SELECT 1 FROM services s WHERE s.artisan_id = NEW.id) THEN 25 ELSE 0 END)
      + (CASE WHEN EXISTS (SELECT 1 FROM availability_windows w WHERE w.artisan_id = NEW.id) THEN 25 ELSE 0 END);
    RETURN NEW;
  END IF;
  provider := CASE WHEN TG_OP = 'DELETE' THEN OLD.artisan_id ELSE NEW.artisan_id END;
  UPDATE artisans SET profile_score = calculate_profile_score(provider), updated_at = now() WHERE id = provider;
  RETURN COALESCE(NEW, OLD);
END;
$$;

ALTER TABLE availability_windows ADD COLUMN IF NOT EXISTS buffer_minutes integer NOT NULL DEFAULT 0 CHECK(buffer_minutes BETWEEN 0 AND 120);
ALTER TABLE availability_windows ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz;
ALTER TABLE availability_windows ADD COLUMN IF NOT EXISTS blackout_dates date[] NOT NULL DEFAULT '{}';

-- Capacity is one simultaneous appointment per solo provider. Window replacement
-- retires unbooked inventory only. Held and booked slots keep their original FK.
CREATE OR REPLACE FUNCTION set_artisan_availability(target_user uuid, target_artisan uuid, windows jsonb)
RETURNS SETOF availability_windows LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE provider artisans; input jsonb; opening availability_windows; inserted integer;
BEGIN
  SELECT a.* INTO provider FROM artisans a JOIN users u ON u.id=a.user_id AND u.tenant_id=a.tenant_id
    WHERE a.id=target_artisan AND u.id=target_user AND u.is_active AND u.role='artisan' FOR UPDATE OF a;
  IF NOT FOUND THEN RAISE EXCEPTION 'PROVIDER_NOT_FOUND'; END IF;
  IF windows IS NULL OR jsonb_typeof(windows)<>'array' OR jsonb_array_length(windows) NOT BETWEEN 1 AND 31
    THEN RAISE EXCEPTION 'INVALID_WINDOWS'; END IF;
  UPDATE availability_windows SET withdrawn_at=now() WHERE artisan_id=provider.id AND withdrawn_at IS NULL AND ends_at>now();
  UPDATE booking_slots SET status='cancelled' WHERE artisan_id=provider.id AND status='available' AND start_at>now();
  FOR input IN SELECT value FROM jsonb_array_elements(windows) LOOP
    IF coalesce((input->>'max_bookings_per_slot')::integer,1) <> 1
      OR (input->>'starts_at')::timestamptz <= now()
      OR (input->>'ends_at')::timestamptz > (input->>'starts_at')::timestamptz + interval '31 days'
      OR (input->>'slot_interval_minutes')::integer NOT BETWEEN 5 AND 1440
      THEN RAISE EXCEPTION 'INVALID_WINDOW_OR_CAPACITY'; END IF;
    IF EXISTS (SELECT 1 FROM availability_windows w WHERE w.artisan_id=provider.id AND w.withdrawn_at IS NULL
      AND tstzrange(w.starts_at,w.ends_at) && tstzrange((input->>'starts_at')::timestamptz,(input->>'ends_at')::timestamptz))
      THEN RAISE EXCEPTION 'OVERLAPPING_WINDOWS'; END IF;
    INSERT INTO availability_windows(tenant_id,artisan_id,starts_at,ends_at,slot_interval_minutes,buffer_minutes,blackout_dates)
      VALUES (provider.tenant_id,provider.id,(input->>'starts_at')::timestamptz,(input->>'ends_at')::timestamptz,
        (input->>'slot_interval_minutes')::integer,coalesce((input->>'buffer_minutes')::integer,0),
        ARRAY(SELECT value::date FROM jsonb_array_elements_text(coalesce(input->'blackout_dates','[]'::jsonb))))
      RETURNING * INTO opening;
    INSERT INTO booking_slots(tenant_id,artisan_id,service_id,window_id,start_at,end_at)
      SELECT provider.tenant_id,provider.id,s.id,opening.id,t.start_time,t.start_time+make_interval(mins=>s.duration_minutes)
      FROM services s CROSS JOIN LATERAL generate_series(opening.starts_at,opening.ends_at-make_interval(mins=>s.duration_minutes),
        make_interval(mins=>opening.slot_interval_minutes)) AS t(start_time)
      WHERE s.artisan_id=provider.id AND s.tenant_id=provider.tenant_id AND s.is_active AND s.status='published'
        AND s.currency='NGN' AND s.price_cents>=100
        AND NOT EXISTS (SELECT 1 FROM unnest(opening.blackout_dates) AS d(day_off)
          WHERE tstzrange(d.day_off::timestamp AT TIME ZONE 'Africa/Lagos',(d.day_off+1)::timestamp AT TIME ZONE 'Africa/Lagos')
            && tstzrange(t.start_time,t.start_time+make_interval(mins=>s.duration_minutes)));
    GET DIAGNOSTICS inserted = ROW_COUNT;
    IF inserted=0 THEN RAISE EXCEPTION 'NO_SERVICE_FITS_WINDOW'; END IF;
    RETURN NEXT opening;
  END LOOP;
  UPDATE artisans SET onboarding_status='verification_pending' WHERE id=provider.id AND NOT verified;
  INSERT INTO system_events(tenant_id,event_type,payload,source,created_by,entity_type,entity_id,dedup_key)
    VALUES(provider.tenant_id,'provider.availability_updated',jsonb_build_object('artisan_id',provider.id),
      'artisan_onboarding',target_user::text,'artisan',provider.id,'availability:' || opening.id);
END;
$$;

-- Share the same availability calculation between lookup and the final reservation.
CREATE OR REPLACE FUNCTION marketplace_slot_open(candidate booking_slots)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM availability_windows w
    WHERE w.id=candidate.window_id AND w.tenant_id=candidate.tenant_id AND w.artisan_id=candidate.artisan_id
      AND candidate.status='available' AND candidate.start_at>now() AND w.withdrawn_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM booking_slots occupied JOIN availability_windows prior ON prior.id=occupied.window_id
        WHERE occupied.artisan_id=candidate.artisan_id AND occupied.status IN ('held','booked')
          AND tstzrange(occupied.start_at,occupied.end_at+make_interval(mins=>prior.buffer_minutes))
            && tstzrange(candidate.start_at,candidate.end_at+make_interval(mins=>w.buffer_minutes))
      )
  );
$$;

CREATE OR REPLACE FUNCTION guard_marketplace_hold()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE candidate booking_slots;
BEGIN
  IF NEW.status::text='held' THEN
    PERFORM pg_advisory_xact_lock(hashtext(NEW.artisan_id::text));
    SELECT * INTO candidate FROM booking_slots WHERE id=NEW.slot_id;
    IF NOT FOUND OR NOT marketplace_slot_open(candidate) THEN RAISE EXCEPTION 'SLOT_UNAVAILABLE'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_marketplace_hold ON bookings;
CREATE TRIGGER guard_marketplace_hold BEFORE INSERT ON bookings FOR EACH ROW EXECUTE FUNCTION guard_marketplace_hold();

CREATE OR REPLACE FUNCTION list_marketplace_slots(target_tenant uuid, target_artisan uuid DEFAULT NULL,
  target_service uuid DEFAULT NULL, target_slot uuid DEFAULT NULL, row_limit integer DEFAULT 50, row_offset integer DEFAULT 0)
RETURNS TABLE(id uuid, artisan_id uuid, service_id uuid, start_at timestamptz, end_at timestamptz, status slot_status, price_kobo bigint)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  SELECT s.id,s.artisan_id,s.service_id,s.start_at,s.end_at,s.status,p.price_cents FROM booking_slots s
    JOIN services p ON p.id=s.service_id AND p.tenant_id=s.tenant_id AND p.artisan_id=s.artisan_id
    JOIN artisans a ON a.id=s.artisan_id AND a.tenant_id=s.tenant_id
    WHERE s.tenant_id=target_tenant AND a.verified AND a.is_active AND a.onboarding_status='verified'
      AND p.status='published' AND p.is_active AND p.price_cents>=100 AND p.currency='NGN'
      AND (target_artisan IS NULL OR s.artisan_id=target_artisan)
      AND (target_service IS NULL OR s.service_id=target_service)
      AND (target_slot IS NULL OR s.id=target_slot)
      AND marketplace_slot_open(s)
    ORDER BY s.start_at,s.id LIMIT least(greatest(row_limit,1),100) OFFSET greatest(row_offset,0);
$$;

CREATE OR REPLACE FUNCTION decide_provider_verification(target_actor uuid, target_artisan uuid,
  target_verification uuid, approve boolean, reason text)
RETURNS artisans LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE provider artisans; prior artisan_verifications; decision text;
BEGIN
  SELECT a.* INTO provider FROM artisans a JOIN users u ON u.tenant_id=a.tenant_id
    WHERE a.id=target_artisan AND u.id=target_actor AND u.role IN ('tenant_admin','super_admin') AND u.is_active
    FOR UPDATE OF a;
  IF NOT FOUND THEN RAISE EXCEPTION 'OPERATOR_REQUIRED'; END IF;
  SELECT * INTO prior FROM artisan_verifications WHERE id=target_verification AND artisan_id=provider.id FOR UPDATE;
  IF NOT FOUND OR approve IS NULL THEN RAISE EXCEPTION 'VERIFICATION_NOT_FOUND'; END IF;
  IF (approve AND prior.status='approved') OR (NOT approve AND prior.status='rejected') THEN RETURN provider; END IF;
  IF approve AND (prior.status<>'pending' OR provider.onboarding_status<>'verification_pending'
    OR nullif(btrim(provider.business_name),'') IS NULL OR nullif(btrim(provider.category),'') IS NULL
    OR nullif(btrim(provider.city),'') IS NULL OR NOT EXISTS(
      SELECT 1 FROM booking_slots b JOIN services s ON s.id=b.service_id AND s.artisan_id=b.artisan_id
      WHERE b.artisan_id=provider.id AND b.tenant_id=provider.tenant_id AND s.status='published'
        AND s.is_active AND s.price_cents>=100 AND s.currency='NGN' AND marketplace_slot_open(b)))
    THEN RAISE EXCEPTION 'PROVIDER_NOT_READY'; END IF;
  IF NOT approve AND nullif(btrim(reason),'') IS NULL THEN RAISE EXCEPTION 'REASON_REQUIRED'; END IF;
  decision := CASE WHEN approve THEN 'provider.verified' WHEN prior.status='approved' THEN 'provider.suspended' ELSE 'provider.rejected' END;
  UPDATE artisan_verifications SET status=CASE WHEN approve THEN 'approved'::artisan_verification_status ELSE 'rejected' END,
    notes=reason,updated_at=now() WHERE id=target_verification;
  UPDATE artisans SET verified=approve, is_active=approve,
    onboarding_status=CASE WHEN approve THEN 'verified'::artisan_onboarding_status ELSE 'rejected' END
    WHERE id=target_artisan RETURNING * INTO provider;
  IF provider.business_id IS NOT NULL THEN
    UPDATE businesses SET name=provider.business_name,category=provider.category,description=provider.description,
      is_active=approve, lifecycle_status=CASE WHEN approve THEN 'ACTIVE' ELSE 'SUSPENDED' END,
      published_at=CASE WHEN approve THEN now() ELSE published_at END, updated_at=now()
      WHERE id=provider.business_id AND owner_user_id=provider.user_id AND tenant_id=provider.tenant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'PROVIDER_BUSINESS_MISMATCH'; END IF;
  END IF;
  INSERT INTO system_events(tenant_id,event_type,payload,source,created_by,entity_type,entity_id,dedup_key)
    VALUES (provider.tenant_id,decision,jsonb_build_object('artisan_id',provider.id,'verification_id',prior.id,'reason',reason),
      'admin_artisans',target_actor::text,'artisan',provider.id,decision || ':' || prior.id);
  RETURN provider;
END;
$$;

REVOKE EXECUTE ON FUNCTION set_artisan_availability(uuid,uuid,jsonb), marketplace_slot_open(booking_slots),
  list_marketplace_slots(uuid,uuid,uuid,uuid,integer,integer), decide_provider_verification(uuid,uuid,uuid,boolean,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION set_artisan_availability(uuid,uuid,jsonb), marketplace_slot_open(booking_slots),
  list_marketplace_slots(uuid,uuid,uuid,uuid,integer,integer), decide_provider_verification(uuid,uuid,uuid,boolean,text)
  TO service_role;

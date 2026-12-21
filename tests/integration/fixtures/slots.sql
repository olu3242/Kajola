-- Synthetic participants in an isolated cluster. Never load this into a hosted project.
CREATE SCHEMA qa;
CREATE TABLE qa.slots(cohort int PRIMARY KEY, slot_id uuid, service_id uuid, artisan_id uuid, customer_id uuid, tenant_id uuid);
CREATE TABLE qa.results(cohort int, client int, won boolean, latency_ms numeric, PRIMARY KEY (cohort,client));
DO $$
DECLARE tid uuid; customer uuid; provider uuid; employee uuid; svc uuid; win uuid; slot uuid; n integer;
BEGIN
  INSERT INTO tenants(name,slug) VALUES ('Race fixture','race') RETURNING id INTO tid;
  INSERT INTO users(tenant_id,auth_uid,role,phone) VALUES(tid,gen_random_uuid(),'client','00000000111') RETURNING id INTO customer;
  INSERT INTO users(tenant_id,auth_uid,role,phone) VALUES(tid,gen_random_uuid(),'artisan','00000000112') RETURNING id INTO employee;
  INSERT INTO artisans(tenant_id,user_id,business_name,category,verified,is_active,onboarding_status)
    VALUES(tid,employee,'Race fixture','Test',true,true,'verified') RETURNING id INTO provider;
  INSERT INTO services(tenant_id,artisan_id,name,duration_minutes,price_cents,status,is_active)
    VALUES(tid,provider,'Appointment',45,1000000,'published',true) RETURNING id INTO svc;
  INSERT INTO availability_windows(tenant_id,artisan_id,starts_at,ends_at,slot_interval_minutes)
    VALUES(tid,provider,now()+interval '1 day',now()+interval '5 days',60) RETURNING id INTO win;
  FOREACH n IN ARRAY ARRAY[2,20,50,80] LOOP
    INSERT INTO booking_slots(tenant_id,artisan_id,service_id,window_id,start_at,end_at)
      VALUES(tid,provider,svc,win,now()+make_interval(hours=>24+n),now()+make_interval(hours=>25+n))
      RETURNING id INTO slot;
    INSERT INTO qa.slots VALUES(n,slot,svc,provider,customer,tid);
  END LOOP;
END $$;
CREATE FUNCTION qa.attempt(group_size integer,client_num integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE item qa.slots; winner boolean:=false; started timestamptz;
BEGIN
  SELECT * INTO STRICT item FROM qa.slots WHERE cohort=group_size;
  started:=clock_timestamp();
  BEGIN
    PERFORM pilot_hold(item.slot_id,item.service_id,item.artisan_id,item.customer_id,item.tenant_id,gen_random_uuid(),1000000);
    winner:=true;
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'SLOT_UNAVAILABLE' THEN RAISE; END IF;
  END;
  INSERT INTO qa.results VALUES(group_size,client_num,winner,extract(epoch FROM clock_timestamp()-started)*1000);
END $$;

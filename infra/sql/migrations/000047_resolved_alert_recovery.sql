-- Recovery covers notification obligations only; original faults/outbox/attempts are untouched.
CREATE FUNCTION lifecycle_alert_original_fingerprint(target bigint) RETURNS text LANGUAGE sql STABLE SET timezone='UTC' AS $$
 SELECT encode(sha256(convert_to(jsonb_build_object('fault',to_jsonb(f),'outbox',to_jsonb(o),'attempts',
   COALESCE((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.attempt_number,a.id) FROM lifecycle_alert_delivery_attempts a WHERE a.outbox_id=o.id),'[]'::jsonb))::text,'UTF8')),'hex')
 FROM lifecycle_alert_outbox o JOIN lifecycle_faults f ON f.id=o.fault_id WHERE o.id=target
$$;
CREATE TABLE lifecycle_alert_recovery_batches (
 id uuid PRIMARY KEY,
 account_id text NOT NULL,
 version integer NOT NULL CHECK(version=1),
 destination_digest text NOT NULL CHECK(destination_digest ~ '^[0-9a-f]{64}$'),
 canonical_manifest text NOT NULL,
 manifest_hash text NOT NULL CHECK(manifest_hash=encode(sha256(convert_to(canonical_manifest,'UTF8')),'hex')),
 payload text NOT NULL CHECK(length(payload)<=4000),
 payload_hash text NOT NULL CHECK(payload_hash=encode(sha256(convert_to(payload,'UTF8')),'hex')),
 creation_process_id text NOT NULL,
 creation_checkpoint_id bigint NOT NULL REFERENCES reconciliation_runs(id),
 creation_session_id text NOT NULL,
 creation_generation bigint NOT NULL CHECK(creation_generation>0),
 member_count integer NOT NULL CHECK(member_count BETWEEN 1 AND 50),
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','SENDING','FAILED','UNKNOWN','ACKNOWLEDGED_PENDING_VALIDATION','COVERED')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
 next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 lease_token uuid,
 lease_expires_at timestamptz,
 provider_message_id text CHECK(provider_message_id ~ '^[1-9][0-9]*$'),
 acknowledged_at timestamptz,
 hold_reason text,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,account_id),
 CHECK((lease_token IS NULL)=(lease_expires_at IS NULL)),
 CHECK((status='SENDING')=(lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
 CHECK((provider_message_id IS NULL)=(acknowledged_at IS NULL)),
 CHECK((status IN ('ACKNOWLEDGED_PENDING_VALIDATION','COVERED'))=(provider_message_id IS NOT NULL AND acknowledged_at IS NOT NULL))
);
CREATE UNIQUE INDEX lifecycle_alert_recovery_one_unfinished ON lifecycle_alert_recovery_batches(account_id) WHERE status<>'COVERED';
CREATE TABLE lifecycle_alert_recovery_members (
 batch_id uuid NOT NULL,
 account_id text NOT NULL,
 outbox_id bigint PRIMARY KEY REFERENCES lifecycle_alert_outbox(id),
 fault_id bigint NOT NULL UNIQUE REFERENCES lifecycle_faults(id),
 fingerprint text NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
 resolved_at timestamptz NOT NULL,
 FOREIGN KEY(batch_id,account_id) REFERENCES lifecycle_alert_recovery_batches(id,account_id),
 UNIQUE(batch_id,outbox_id,fingerprint)
);
CREATE TABLE lifecycle_alert_recovery_attempts (
 batch_id uuid NOT NULL REFERENCES lifecycle_alert_recovery_batches(id),
 attempt_number integer NOT NULL CHECK(attempt_number BETWEEN 1 AND 3),
 lease_token uuid NOT NULL UNIQUE,
 destination_digest text NOT NULL CHECK(destination_digest ~ '^[0-9a-f]{64}$'),
 status text NOT NULL CHECK(status IN ('SENDING','DELIVERED','UNKNOWN','FAILED')),
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 ended_at timestamptz,
 provider_message_id text CHECK(provider_message_id ~ '^[1-9][0-9]*$'),
 error_code text,
 PRIMARY KEY(batch_id,attempt_number),
 CHECK((status='SENDING')=(ended_at IS NULL)),
 CHECK((status='DELIVERED')=(provider_message_id IS NOT NULL))
);
CREATE TABLE lifecycle_alert_recovery_dispositions (
 batch_id uuid PRIMARY KEY REFERENCES lifecycle_alert_recovery_batches(id),
 manifest_hash text NOT NULL,
 payload_hash text NOT NULL,
 destination_digest text NOT NULL,
 checkpoint_id bigint NOT NULL REFERENCES reconciliation_runs(id),
 process_id text NOT NULL,
 session_id text NOT NULL,
 generation bigint NOT NULL CHECK(generation>0),
 activated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION lifecycle_alert_recovery_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'recovery audit is immutable'; END IF;
 IF TG_TABLE_NAME IN ('lifecycle_alert_recovery_members','lifecycle_alert_recovery_dispositions') THEN RAISE EXCEPTION 'recovery audit is immutable'; END IF;
 IF TG_TABLE_NAME='lifecycle_alert_recovery_batches' THEN
   IF (to_jsonb(NEW)-ARRAY['status','attempts','next_attempt_at','lease_token','lease_expires_at','provider_message_id','acknowledged_at','hold_reason']) IS DISTINCT FROM
      (to_jsonb(OLD)-ARRAY['status','attempts','next_attempt_at','lease_token','lease_expires_at','provider_message_id','acknowledged_at','hold_reason'])
      OR NEW.attempts<OLD.attempts OR NEW.attempts>OLD.attempts+1
      OR (OLD.status='COVERED' AND NEW IS DISTINCT FROM OLD)
      OR (OLD.acknowledged_at IS NOT NULL AND (NEW.acknowledged_at IS DISTINCT FROM OLD.acknowledged_at OR NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id))
   THEN RAISE EXCEPTION 'recovery batch identity or audit mutation'; END IF;
 ELSE
   IF OLD.status<>'SENDING' OR NEW.status='SENDING' OR
      (to_jsonb(NEW)-ARRAY['status','ended_at','provider_message_id','error_code']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','ended_at','provider_message_id','error_code'])
   THEN RAISE EXCEPTION 'recovery attempt mutation'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recovery_batch_immutable BEFORE UPDATE OR DELETE ON lifecycle_alert_recovery_batches FOR EACH ROW EXECUTE FUNCTION lifecycle_alert_recovery_immutable();
CREATE TRIGGER recovery_member_immutable BEFORE UPDATE OR DELETE ON lifecycle_alert_recovery_members FOR EACH ROW EXECUTE FUNCTION lifecycle_alert_recovery_immutable();
CREATE TRIGGER recovery_attempt_immutable BEFORE UPDATE OR DELETE ON lifecycle_alert_recovery_attempts FOR EACH ROW EXECUTE FUNCTION lifecycle_alert_recovery_immutable();
CREATE TRIGGER recovery_disposition_immutable BEFORE UPDATE OR DELETE ON lifecycle_alert_recovery_dispositions FOR EACH ROW EXECUTE FUNCTION lifecycle_alert_recovery_immutable();
CREATE FUNCTION lifecycle_alert_recovery_validate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b lifecycle_alert_recovery_batches; m jsonb;
BEGIN
 SELECT * INTO b FROM lifecycle_alert_recovery_batches WHERE id=COALESCE(to_jsonb(NEW)->>'id',to_jsonb(NEW)->>'batch_id')::uuid;
 m=b.canonical_manifest::jsonb;
 IF m->>'batchId' IS DISTINCT FROM b.id::text OR m->>'accountId' IS DISTINCT FROM b.account_id OR m->>'version' IS DISTINCT FROM '1'
   OR m->>'destinationDigest' IS DISTINCT FROM b.destination_digest OR m->>'payloadHash' IS DISTINCT FROM b.payload_hash
   OR m->>'processId' IS DISTINCT FROM b.creation_process_id OR m->>'checkpointId' IS DISTINCT FROM b.creation_checkpoint_id::text
   OR m->>'sessionId' IS DISTINCT FROM b.creation_session_id OR m->>'generation' IS DISTINCT FROM b.creation_generation::text
   OR jsonb_array_length(m->'members') IS DISTINCT FROM b.member_count
   OR (SELECT count(*) FROM lifecycle_alert_recovery_members WHERE batch_id=b.id)<>b.member_count
   OR EXISTS(SELECT 1 FROM lifecycle_alert_recovery_members r WHERE r.batch_id=b.id AND NOT EXISTS(
     SELECT 1 FROM jsonb_array_elements(m->'members') j WHERE j->>'outboxId'=r.outbox_id::text AND j->>'faultId'=r.fault_id::text AND j->>'fingerprint'=r.fingerprint AND (j->>'resolvedAt')::timestamptz=r.resolved_at))
 THEN RAISE EXCEPTION 'recovery immutable membership mismatch'; END IF;
 IF b.attempts<>(SELECT count(*) FROM lifecycle_alert_recovery_attempts WHERE batch_id=b.id)
   OR b.attempts<>COALESCE((SELECT max(attempt_number) FROM lifecycle_alert_recovery_attempts WHERE batch_id=b.id),0)
   OR EXISTS(SELECT 1 FROM lifecycle_alert_recovery_attempts WHERE batch_id=b.id AND destination_digest<>b.destination_digest)
   OR (b.status='SENDING') IS DISTINCT FROM EXISTS(SELECT 1 FROM lifecycle_alert_recovery_attempts a WHERE a.batch_id=b.id AND a.status='SENDING' AND a.lease_token=b.lease_token AND a.attempt_number=b.attempts)
 THEN RAISE EXCEPTION 'recovery attempt accounting mismatch'; END IF;
 IF b.acknowledged_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM lifecycle_alert_recovery_attempts WHERE batch_id=b.id AND status='DELIVERED' AND provider_message_id=b.provider_message_id)
 THEN RAISE EXCEPTION 'recovery acknowledgement missing'; END IF;
 IF (b.status='COVERED') IS DISTINCT FROM EXISTS(SELECT 1 FROM lifecycle_alert_recovery_dispositions d WHERE d.batch_id=b.id AND d.manifest_hash=b.manifest_hash AND d.payload_hash=b.payload_hash AND d.destination_digest=b.destination_digest)
 THEN RAISE EXCEPTION 'recovery disposition mismatch'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER recovery_batch_valid AFTER INSERT OR UPDATE ON lifecycle_alert_recovery_batches DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lifecycle_alert_recovery_validate();
CREATE CONSTRAINT TRIGGER recovery_member_valid AFTER INSERT ON lifecycle_alert_recovery_members DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lifecycle_alert_recovery_validate();
CREATE CONSTRAINT TRIGGER recovery_attempt_valid AFTER INSERT OR UPDATE ON lifecycle_alert_recovery_attempts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lifecycle_alert_recovery_validate();
CREATE CONSTRAINT TRIGGER recovery_disposition_valid AFTER INSERT ON lifecycle_alert_recovery_dispositions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lifecycle_alert_recovery_validate();

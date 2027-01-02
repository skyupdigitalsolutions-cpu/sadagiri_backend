-- Put at the END of the first migration. Every rule here maps to an error code in packages/contracts.

-- Users
ALTER TABLE users
  ADD CONSTRAINT users_mobile_format CHECK (mobile ~ '^\+91[6-9][0-9]{9}$'),
  ADD CONSTRAINT users_email_lowercase CHECK (email = lower(email)),
  ADD CONSTRAINT users_gov_id_last4 CHECK (government_id_last4 ~ '^[0-9A-Z]{4}$');
CREATE INDEX users_name_trgm ON users USING gin (name gin_trgm_ops);

-- Patients
ALTER TABLE patients
  ADD CONSTRAINT patients_pincode CHECK (address_pincode ~ '^[1-9][0-9]{5}$'),
  ADD CONSTRAINT patients_dob_past CHECK (date_of_birth <= CURRENT_DATE);
CREATE INDEX patients_name_trgm ON patients USING gin (name gin_trgm_ops);

-- One family member per patient: a pending request or an active link blocks a second one
-- (FAMILY_LIMIT_REACHED from admin, PATIENT_LINKED from self-registration)
CREATE UNIQUE INDEX family_links_one_per_patient
  ON family_links (patient_id) WHERE status IN ('pending', 'active');

-- A staff member is assigned to a patient at most once at a time
CREATE UNIQUE INDEX patient_assignments_one_current
  ON patient_assignments (patient_id, staff_id) WHERE unassigned_at IS NULL;

-- Visits: valid time window, and no overlapping live visits per staff member (VISIT_OVERLAP)
ALTER TABLE visits
  ADD CONSTRAINT visits_time_order CHECK (end_time > start_time),
  ADD CONSTRAINT visits_check_out_after_in CHECK (check_out_at IS NULL OR check_in_at IS NULL OR check_out_at >= check_in_at),
  ADD CONSTRAINT visits_no_caretaker_overlap EXCLUDE USING gist (
    caretaker_id WITH =,
    tsrange(date + start_time, date + end_time) WITH &&
  ) WHERE (status IN ('scheduled', 'in_progress'));

-- Care updates: vital-sign ranges (packages/validation VITAL_RANGES), rejection needs a reason,
-- one non-rejected visit report per visit (a rejected one can be resubmitted), one task update per task per visit.
-- The kind rules below came later, with migration 20270102150000_care_update_tasks (ADR 0017): the first migration
-- still has the old one-per-visit index, and that migration drops and recreates it (new and existing databases).
ALTER TABLE care_updates
  ADD CONSTRAINT care_updates_temperature_f CHECK (temperature_f BETWEEN 90 AND 110),
  ADD CONSTRAINT care_updates_bp_systolic   CHECK (bp_systolic BETWEEN 50 AND 300),
  ADD CONSTRAINT care_updates_bp_diastolic  CHECK (bp_diastolic BETWEEN 30 AND 200),
  ADD CONSTRAINT care_updates_bp_order      CHECK (bp_systolic IS NULL OR bp_diastolic IS NULL OR bp_systolic > bp_diastolic),
  ADD CONSTRAINT care_updates_pulse         CHECK (pulse BETWEEN 20 AND 250),
  ADD CONSTRAINT care_updates_spo2          CHECK (spo2 BETWEEN 50 AND 100),
  ADD CONSTRAINT care_updates_weight_kg     CHECK (weight_kg BETWEEN 1 AND 500),
  ADD CONSTRAINT care_updates_blood_sugar   CHECK (blood_sugar BETWEEN 20 AND 600),
  ADD CONSTRAINT care_updates_rejection_reason CHECK (status <> 'rejected' OR rejection_reason IS NOT NULL);
CREATE UNIQUE INDEX care_updates_one_per_visit
  ON care_updates (visit_id) WHERE visit_id IS NOT NULL AND status <> 'rejected' AND kind = 'visit';
CREATE UNIQUE INDEX care_updates_one_per_task
  ON care_updates (visit_id, plan_task_id) WHERE kind = 'task';
ALTER TABLE care_updates
  ADD CONSTRAINT care_updates_kind_shape CHECK (
    (kind = 'visit' AND plan_task_id IS NULL AND withdrawn_at IS NULL)
    OR (kind = 'task' AND plan_task_id IS NOT NULL AND visit_id IS NOT NULL)
  ),
  ADD CONSTRAINT care_updates_withdrawn_rejected CHECK (withdrawn_at IS NULL OR status = 'rejected');

-- Prescriptions: rejection needs a reason; something must say what was prescribed
ALTER TABLE prescriptions
  ADD CONSTRAINT prescriptions_rejection_reason CHECK (status <> 'rejected' OR rejection_reason IS NOT NULL),
  ADD CONSTRAINT prescriptions_has_details CHECK (jsonb_array_length(medicines) > 0 OR medication_details IS NOT NULL);

-- Uploads: JPEG/PNG/PDF only, 10 MB cap (5 MB for photos is checked by the API per context)
ALTER TABLE uploads
  ADD CONSTRAINT uploads_size CHECK (size_bytes BETWEEN 1 AND 10485760),
  ADD CONSTRAINT uploads_mime CHECK (mime_type IN ('image/jpeg', 'image/png', 'application/pdf'));

-- Unread counts never go negative
ALTER TABLE conversation_participants
  ADD CONSTRAINT conversation_participants_unread CHECK (unread_count >= 0);

-- Audit log: append-only. UPDATE is blocked for every role; DELETE only via the purge function.
CREATE FUNCTION audit_logs_block_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only';
END $$;
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_block_update();

-- Called daily by the BullMQ "audit-retention" job. Deletes in batches to keep locks short.
CREATE FUNCTION purge_audit_logs(retention interval DEFAULT interval '365 days', batch_size int DEFAULT 5000)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  deleted bigint := 0;
  n bigint;
BEGIN
  LOOP
    DELETE FROM audit_logs WHERE id IN (
      SELECT id FROM audit_logs WHERE created_at < now() - retention LIMIT batch_size
    );
    GET DIAGNOSTICS n = ROW_COUNT;
    deleted := deleted + n;
    EXIT WHEN n < batch_size;
  END LOOP;
  RETURN deleted;
END $$;

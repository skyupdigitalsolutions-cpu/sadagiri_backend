-- ===== prisma/sql/before.sql =====
-- Put at the TOP of the first migration (before the CREATE TABLE statements Prisma generates).
CREATE EXTENSION IF NOT EXISTS pg_trgm;     -- fast ILIKE name search
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- uuid equality inside the visit-overlap exclusion constraint
CREATE SEQUENCE IF NOT EXISTS patient_code_seq START 1001;   -- patients.patient_code default: 'P-' || nextval
CREATE SEQUENCE IF NOT EXISTS alert_reference_seq START 1;   -- alerts.reference: EM-YYMM-0001 / CN-YYMM-0001 (formatted by the API)

-- ===== Prisma generated =====
-- CreateEnum
CREATE TYPE "Role" AS ENUM ('super_admin', 'admin', 'caretaker', 'nurse', 'doctor', 'family');

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('pending_approval', 'active', 'deactivated', 'rejected', 'locked');

-- CreateEnum
CREATE TYPE "Designation" AS ENUM ('caretaker', 'nurse', 'doctor');

-- CreateEnum
CREATE TYPE "GovernmentIdType" AS ENUM ('aadhaar', 'pan', 'driving_licence');

-- CreateEnum
CREATE TYPE "Gender" AS ENUM ('male', 'female', 'other');

-- CreateEnum
CREATE TYPE "Relationship" AS ENUM ('son', 'daughter', 'spouse', 'sibling', 'grandchild', 'parent', 'relative', 'guardian', 'other');

-- CreateEnum
CREATE TYPE "BloodGroup" AS ENUM ('A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-');

-- CreateEnum
CREATE TYPE "PatientStatus" AS ENUM ('active', 'inactive', 'discharged');

-- CreateEnum
CREATE TYPE "AssignmentRole" AS ENUM ('caretaker', 'nurse', 'doctor');

-- CreateEnum
CREATE TYPE "FamilyLinkStatus" AS ENUM ('pending', 'active', 'rejected', 'removed');

-- CreateEnum
CREATE TYPE "TaskCategory" AS ENUM ('personal_care', 'food_nutrition', 'mobility', 'medication', 'vitals');

-- CreateEnum
CREATE TYPE "TaskFrequency" AS ENUM ('every_visit', 'daily', 'weekly', 'as_needed');

-- CreateEnum
CREATE TYPE "CarePlanStatus" AS ENUM ('active', 'draft', 'completed', 'archived');

-- CreateEnum
CREATE TYPE "VisitStatus" AS ENUM ('scheduled', 'in_progress', 'completed', 'cancelled', 'missed');

-- CreateEnum
CREATE TYPE "CareUpdateStatus" AS ENUM ('pending_approval', 'approved', 'rejected');

-- CreateEnum
CREATE TYPE "RejectionCategory" AS ENUM ('incomplete_tasks', 'incorrect_information', 'missing_details', 'other');

-- CreateEnum
CREATE TYPE "PrescriptionStatus" AS ENUM ('pending', 'approved', 'rejected');

-- CreateEnum
CREATE TYPE "Severity" AS ENUM ('low', 'medium', 'high', 'critical');

-- CreateEnum
CREATE TYPE "AlertStatus" AS ENUM ('open', 'assigned', 'in_progress', 'resolved', 'closed');

-- CreateEnum
CREATE TYPE "AlertSource" AS ENUM ('concern', 'emergency');

-- CreateEnum
CREATE TYPE "AlertEventAction" AS ENUM ('reported', 'assigned', 'status_changed', 'note');

-- CreateEnum
CREATE TYPE "MedicalRecordType" AS ENUM ('lab_report', 'discharge_summary', 'care_plan', 'other');

-- CreateEnum
CREATE TYPE "MedicalRecordStatus" AS ENUM ('approved', 'archived');

-- CreateEnum
CREATE TYPE "UploadContext" AS ENUM ('care_update_photo', 'emergency_photo', 'id_document', 'relationship_proof', 'profile_photo', 'prescription', 'medical_record', 'doctor_visit_attachment', 'message_attachment');

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('care_update_submitted', 'care_update_approved', 'care_update_rejected', 'visit_scheduled', 'visit_reminder', 'visit_started', 'visit_completed', 'visit_cancelled', 'visit_missed', 'schedule_changed', 'prescription_submitted', 'prescription_approved', 'prescription_rejected', 'record_published', 'new_message', 'emergency_reported', 'emergency_assigned', 'concern_raised', 'concern_resolved', 'registration_pending', 'account_approved', 'account_rejected', 'access_removed');

-- CreateEnum
CREATE TYPE "ProfileChangeField" AS ENUM ('mobile', 'address', 'qualification', 'photo');

-- CreateEnum
CREATE TYPE "RequestStatus" AS ENUM ('pending', 'approved', 'rejected');

-- CreateEnum
CREATE TYPE "ApprovalSubject" AS ENUM ('user_registration', 'family_link', 'care_update', 'prescription', 'profile_change');

-- CreateEnum
CREATE TYPE "ApprovalDecision" AS ENUM ('approved', 'rejected');

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('create', 'update', 'delete', 'approve', 'reject', 'login', 'logout', 'password_change', 'status_change');

-- CreateEnum
CREATE TYPE "DevicePlatform" AS ENUM ('android', 'ios', 'web');

-- CreateEnum
CREATE TYPE "AuditResource" AS ENUM ('user', 'patient', 'care_update', 'visit', 'prescription', 'medical_record', 'care_plan', 'alert', 'conversation', 'settings');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(100) NOT NULL,
    "email" VARCHAR(254),
    "mobile" VARCHAR(13) NOT NULL,
    "password_hash" VARCHAR(255) NOT NULL,
    "role" "Role" NOT NULL,
    "account_status" "AccountStatus" NOT NULL DEFAULT 'pending_approval',
    "designation" "Designation",
    "specialisation" VARCHAR(120),
    "registration_number" VARCHAR(40),
    "qualification" VARCHAR(200),
    "experience" VARCHAR(200),
    "clinic" VARCHAR(200),
    "trusted_prescriber" BOOLEAN NOT NULL DEFAULT false,
    "on_leave_until" DATE,
    "government_id_type" "GovernmentIdType",
    "government_id_encrypted" TEXT,
    "government_id_last4" CHAR(4),
    "government_id_hash" CHAR(64),
    "government_id_upload_id" UUID,
    "photo_upload_id" UUID,
    "address_street" VARCHAR(500),
    "address_city" VARCHAR(100),
    "address_state" VARCHAR(100),
    "address_pincode" CHAR(6),
    "notification_preferences" JSONB NOT NULL DEFAULT '{}',
    "language" VARCHAR(5) NOT NULL DEFAULT 'en',
    "login_attempts" INTEGER NOT NULL DEFAULT 0,
    "lock_until" TIMESTAMPTZ(3),
    "last_login_at" TIMESTAMPTZ(3),
    "last_active_at" TIMESTAMPTZ(3),
    "password_changed_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,
    "approved_by_id" UUID,
    "approved_at" TIMESTAMPTZ(3),
    "rejection_reason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 1,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "refresh_token_hash" CHAR(64) NOT NULL,
    "platform" "DevicePlatform" NOT NULL,
    "device_name" VARCHAR(100),
    "user_agent" VARCHAR(500),
    "ip_address" INET,
    "remember_me" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_tokens" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "token" VARCHAR(512) NOT NULL,
    "platform" "DevicePlatform" NOT NULL,
    "device_name" VARCHAR(100),
    "app_version" VARCHAR(20),
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "uploads" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "owner_id" UUID,
    "context" "UploadContext" NOT NULL,
    "storage_key" VARCHAR(500) NOT NULL,
    "file_name" VARCHAR(255) NOT NULL,
    "mime_type" VARCHAR(100) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "sha256" CHAR(64),
    "thumbnail_key" VARCHAR(500),
    "attached_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "uploads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "patients" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "patient_code" VARCHAR(12) NOT NULL DEFAULT ('P-'::text || nextval('patient_code_seq'::regclass)),
    "name" VARCHAR(100) NOT NULL,
    "gender" "Gender" NOT NULL,
    "date_of_birth" DATE NOT NULL,
    "photo_upload_id" UUID,
    "contact_number" VARCHAR(15),
    "address_street" VARCHAR(200),
    "address_area" VARCHAR(100),
    "address_city" VARCHAR(100),
    "address_state" VARCHAR(100),
    "address_pincode" CHAR(6),
    "address_landmark" VARCHAR(200),
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "emergency_contact_name" VARCHAR(100),
    "emergency_contact_mobile" VARCHAR(15),
    "emergency_contact_relation" VARCHAR(50),
    "medical_conditions" VARCHAR(2000),
    "allergies" VARCHAR(1000),
    "blood_group" "BloodGroup",
    "status" "PatientStatus" NOT NULL DEFAULT 'active',
    "created_by_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "patients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "patient_assignments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "patient_id" UUID NOT NULL,
    "staff_id" UUID NOT NULL,
    "role" "AssignmentRole" NOT NULL,
    "assigned_by_id" UUID,
    "assigned_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "unassigned_at" TIMESTAMPTZ(3),
    "is_demo" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "patient_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "family_links" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "patient_id" UUID NOT NULL,
    "family_user_id" UUID NOT NULL,
    "relationship" "Relationship" NOT NULL,
    "relationship_proof_upload_id" UUID,
    "status" "FamilyLinkStatus" NOT NULL DEFAULT 'pending',
    "approved_by_id" UUID,
    "linked_at" TIMESTAMPTZ(3),
    "removed_at" TIMESTAMPTZ(3),
    "rejection_reason" VARCHAR(500),
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "family_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "care_plans" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "patient_id" UUID NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "description" VARCHAR(2000),
    "status" "CarePlanStatus" NOT NULL DEFAULT 'active',
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "doctor_instructions" VARCHAR(5000),
    "created_by_id" UUID,
    "cloned_from_id" UUID,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "care_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "care_plan_tasks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "care_plan_id" UUID NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "category" "TaskCategory" NOT NULL,
    "frequency" "TaskFrequency" NOT NULL DEFAULT 'every_visit',
    "instructions" VARCHAR(2000),
    "required" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "care_plan_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "visits" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "patient_id" UUID NOT NULL,
    "caretaker_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "start_time" TIME(0) NOT NULL,
    "end_time" TIME(0) NOT NULL,
    "status" "VisitStatus" NOT NULL DEFAULT 'scheduled',
    "recurrence_id" UUID,
    "check_in_at" TIMESTAMPTZ(3),
    "check_out_at" TIMESTAMPTZ(3),
    "check_in_latitude" DECIMAL(9,6),
    "check_in_longitude" DECIMAL(9,6),
    "check_in_distance_m" INTEGER,
    "check_out_latitude" DECIMAL(9,6),
    "check_out_longitude" DECIMAL(9,6),
    "within_radius" BOOLEAN,
    "cancellation_reason" VARCHAR(500),
    "cancelled_by_id" UUID,
    "internal_notes" VARCHAR(2000),
    "created_by_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "visits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "care_updates" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "patient_id" UUID NOT NULL,
    "caretaker_id" UUID NOT NULL,
    "visit_id" UUID,
    "visit_date" DATE NOT NULL,
    "check_in_at" TIMESTAMPTZ(3),
    "check_out_at" TIMESTAMPTZ(3),
    "within_radius" BOOLEAN,
    "temperature_f" DECIMAL(4,1),
    "bp_systolic" SMALLINT,
    "bp_diastolic" SMALLINT,
    "pulse" SMALLINT,
    "spo2" SMALLINT,
    "weight_kg" DECIMAL(5,1),
    "blood_sugar" SMALLINT,
    "nutrition" JSONB,
    "mobility" JSONB,
    "notes" VARCHAR(5000) NOT NULL,
    "status" "CareUpdateStatus" NOT NULL DEFAULT 'pending_approval',
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMPTZ(3),
    "rejection_reason" VARCHAR(1000),
    "rejection_category" "RejectionCategory",
    "client_updated_at" TIMESTAMPTZ(3),
    "submitted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "care_updates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "care_update_tasks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "care_update_id" UUID NOT NULL,
    "care_plan_task_id" UUID,
    "category" "TaskCategory" NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "done" BOOLEAN NOT NULL DEFAULT false,
    "note" VARCHAR(1000),
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "care_update_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "care_update_concerns" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "care_update_id" UUID NOT NULL,
    "severity" "Severity" NOT NULL,
    "description" VARCHAR(2000) NOT NULL,
    "reported_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "care_update_concerns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "care_update_photos" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "care_update_id" UUID NOT NULL,
    "upload_id" UUID NOT NULL,
    "caption" VARCHAR(200),
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "care_update_photos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prescriptions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "patient_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "prescribed_on" DATE NOT NULL,
    "diagnosis" VARCHAR(300),
    "medicines" JSONB NOT NULL DEFAULT '[]',
    "medication_details" VARCHAR(10000),
    "notes" VARCHAR(2000),
    "upload_id" UUID NOT NULL,
    "status" "PrescriptionStatus" NOT NULL DEFAULT 'pending',
    "published_directly" BOOLEAN NOT NULL DEFAULT false,
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMPTZ(3),
    "rejection_reason" VARCHAR(1000),
    "uploaded_by_id" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "prescriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doctor_visit_records" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "patient_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "visit_at" TIMESTAMPTZ(3) NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "notes" VARCHAR(5000) NOT NULL,
    "follow_up_date" DATE,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "doctor_visit_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doctor_visit_attachments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "doctor_visit_id" UUID NOT NULL,
    "upload_id" UUID NOT NULL,

    CONSTRAINT "doctor_visit_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "medical_records" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "patient_id" UUID NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "type" "MedicalRecordType" NOT NULL,
    "upload_id" UUID NOT NULL,
    "status" "MedicalRecordStatus" NOT NULL DEFAULT 'approved',
    "uploaded_by_id" UUID NOT NULL,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "medical_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "patient_id" UUID,
    "last_message_at" TIMESTAMPTZ(3),
    "last_message_preview" VARCHAR(200),
    "last_message_sender_id" UUID,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversation_participants" (
    "conversation_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "unread_count" INTEGER NOT NULL DEFAULT 0,
    "last_read_at" TIMESTAMPTZ(3),
    "joined_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "conversation_participants_pkey" PRIMARY KEY ("conversation_id","user_id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "conversation_id" UUID NOT NULL,
    "sender_id" UUID NOT NULL,
    "body" VARCHAR(5000) NOT NULL,
    "idempotency_key" VARCHAR(64),
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "message_attachments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "message_id" UUID NOT NULL,
    "upload_id" UUID NOT NULL,

    CONSTRAINT "message_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "recipient_id" UUID NOT NULL,
    "type" "NotificationType" NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "body" VARCHAR(1000) NOT NULL,
    "link" VARCHAR(300),
    "read" BOOLEAN NOT NULL DEFAULT false,
    "read_at" TIMESTAMPTZ(3),
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "channel_push" BOOLEAN NOT NULL DEFAULT true,
    "channel_email" BOOLEAN NOT NULL DEFAULT false,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alerts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "reference" VARCHAR(20) NOT NULL,
    "source" "AlertSource" NOT NULL,
    "patient_id" UUID NOT NULL,
    "care_update_id" UUID,
    "visit_id" UUID,
    "severity" "Severity" NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "description" VARCHAR(2000) NOT NULL,
    "status" "AlertStatus" NOT NULL DEFAULT 'open',
    "reported_by_id" UUID NOT NULL,
    "assigned_to_id" UUID,
    "resolution_notes" VARCHAR(2000),
    "resolved_by_id" UUID,
    "resolved_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alert_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "alert_id" UUID NOT NULL,
    "action" "AlertEventAction" NOT NULL,
    "actor_id" UUID NOT NULL,
    "status" "AlertStatus",
    "note" VARCHAR(2000),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "alert_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alert_photos" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "alert_id" UUID NOT NULL,
    "upload_id" UUID NOT NULL,

    CONSTRAINT "alert_photos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "profile_change_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "field" "ProfileChangeField" NOT NULL,
    "value" VARCHAR(500) NOT NULL,
    "upload_id" UUID,
    "status" "RequestStatus" NOT NULL DEFAULT 'pending',
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMPTZ(3),
    "reason" VARCHAR(500),
    "requested_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profile_change_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_records" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "subject_type" "ApprovalSubject" NOT NULL,
    "subject_id" UUID NOT NULL,
    "decision" "ApprovalDecision" NOT NULL,
    "reason" VARCHAR(1000),
    "category" "RejectionCategory",
    "version" INTEGER,
    "decided_by_id" UUID NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settings" (
    "key" VARCHAR(50) NOT NULL,
    "value" JSONB NOT NULL,
    "updated_by_id" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "settings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "idempotency_keys" (
    "key" VARCHAR(64) NOT NULL,
    "user_id" UUID,
    "method" VARCHAR(10) NOT NULL,
    "path" VARCHAR(300) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "status_code" INTEGER NOT NULL,
    "response_body" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" BIGSERIAL NOT NULL,
    "event_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "aggregate_type" VARCHAR(50) NOT NULL,
    "aggregate_id" UUID NOT NULL,
    "event_type" VARCHAR(100) NOT NULL,
    "payload" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(3),

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "action" "AuditAction" NOT NULL,
    "resource" "AuditResource" NOT NULL,
    "resource_id" VARCHAR(64) NOT NULL,
    "resource_label" VARCHAR(200),
    "performed_by_id" UUID NOT NULL,
    "changes" JSONB,
    "ip_address" INET,
    "user_agent" VARCHAR(500),
    "correlation_id" VARCHAR(64),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_mobile_key" ON "users"("mobile");

-- CreateIndex
CREATE UNIQUE INDEX "users_registration_number_key" ON "users"("registration_number");

-- CreateIndex
CREATE UNIQUE INDEX "users_government_id_hash_key" ON "users"("government_id_hash");

-- CreateIndex
CREATE UNIQUE INDEX "users_government_id_upload_id_key" ON "users"("government_id_upload_id");

-- CreateIndex
CREATE UNIQUE INDEX "users_photo_upload_id_key" ON "users"("photo_upload_id");

-- CreateIndex
CREATE INDEX "users_role_account_status_idx" ON "users"("role", "account_status");

-- CreateIndex
CREATE INDEX "users_account_status_created_at_idx" ON "users"("account_status", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "sessions_refresh_token_hash_key" ON "sessions"("refresh_token_hash");

-- CreateIndex
CREATE INDEX "sessions_user_id_revoked_at_idx" ON "sessions"("user_id", "revoked_at");

-- CreateIndex
CREATE UNIQUE INDEX "device_tokens_token_key" ON "device_tokens"("token");

-- CreateIndex
CREATE INDEX "device_tokens_user_id_idx" ON "device_tokens"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "uploads_storage_key_key" ON "uploads"("storage_key");

-- CreateIndex
CREATE INDEX "uploads_owner_id_created_at_idx" ON "uploads"("owner_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "uploads_attached_at_created_at_idx" ON "uploads"("attached_at", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "patients_patient_code_key" ON "patients"("patient_code");

-- CreateIndex
CREATE UNIQUE INDEX "patients_photo_upload_id_key" ON "patients"("photo_upload_id");

-- CreateIndex
CREATE INDEX "patients_status_idx" ON "patients"("status");

-- CreateIndex
CREATE INDEX "patients_name_date_of_birth_idx" ON "patients"("name", "date_of_birth");

-- CreateIndex
CREATE INDEX "patient_assignments_staff_id_unassigned_at_idx" ON "patient_assignments"("staff_id", "unassigned_at");

-- CreateIndex
CREATE INDEX "patient_assignments_patient_id_unassigned_at_idx" ON "patient_assignments"("patient_id", "unassigned_at");

-- CreateIndex
CREATE UNIQUE INDEX "family_links_relationship_proof_upload_id_key" ON "family_links"("relationship_proof_upload_id");

-- CreateIndex
CREATE INDEX "family_links_family_user_id_status_idx" ON "family_links"("family_user_id", "status");

-- CreateIndex
CREATE INDEX "family_links_patient_id_status_idx" ON "family_links"("patient_id", "status");

-- CreateIndex
CREATE INDEX "care_plans_patient_id_status_idx" ON "care_plans"("patient_id", "status");

-- CreateIndex
CREATE INDEX "care_plan_tasks_care_plan_id_sort_order_idx" ON "care_plan_tasks"("care_plan_id", "sort_order");

-- CreateIndex
CREATE INDEX "visits_patient_id_date_status_idx" ON "visits"("patient_id", "date", "status");

-- CreateIndex
CREATE INDEX "visits_caretaker_id_date_idx" ON "visits"("caretaker_id", "date");

-- CreateIndex
CREATE INDEX "visits_status_date_idx" ON "visits"("status", "date");

-- CreateIndex
CREATE INDEX "care_updates_patient_id_status_visit_date_idx" ON "care_updates"("patient_id", "status", "visit_date" DESC);

-- CreateIndex
CREATE INDEX "care_updates_status_submitted_at_idx" ON "care_updates"("status", "submitted_at");

-- CreateIndex
CREATE INDEX "care_updates_caretaker_id_submitted_at_idx" ON "care_updates"("caretaker_id", "submitted_at" DESC);

-- CreateIndex
CREATE INDEX "care_update_tasks_care_update_id_idx" ON "care_update_tasks"("care_update_id");

-- CreateIndex
CREATE INDEX "care_update_concerns_care_update_id_idx" ON "care_update_concerns"("care_update_id");

-- CreateIndex
CREATE UNIQUE INDEX "care_update_photos_upload_id_key" ON "care_update_photos"("upload_id");

-- CreateIndex
CREATE INDEX "care_update_photos_care_update_id_idx" ON "care_update_photos"("care_update_id");

-- CreateIndex
CREATE UNIQUE INDEX "prescriptions_upload_id_key" ON "prescriptions"("upload_id");

-- CreateIndex
CREATE INDEX "prescriptions_patient_id_status_prescribed_on_idx" ON "prescriptions"("patient_id", "status", "prescribed_on" DESC);

-- CreateIndex
CREATE INDEX "prescriptions_doctor_id_created_at_idx" ON "prescriptions"("doctor_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "prescriptions_status_created_at_idx" ON "prescriptions"("status", "created_at");

-- CreateIndex
CREATE INDEX "doctor_visit_records_patient_id_visit_at_idx" ON "doctor_visit_records"("patient_id", "visit_at" DESC);

-- CreateIndex
CREATE INDEX "doctor_visit_records_doctor_id_visit_at_idx" ON "doctor_visit_records"("doctor_id", "visit_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "doctor_visit_attachments_upload_id_key" ON "doctor_visit_attachments"("upload_id");

-- CreateIndex
CREATE INDEX "doctor_visit_attachments_doctor_visit_id_idx" ON "doctor_visit_attachments"("doctor_visit_id");

-- CreateIndex
CREATE UNIQUE INDEX "medical_records_upload_id_key" ON "medical_records"("upload_id");

-- CreateIndex
CREATE INDEX "medical_records_patient_id_type_created_at_idx" ON "medical_records"("patient_id", "type", "created_at" DESC);

-- CreateIndex
CREATE INDEX "conversations_last_message_at_idx" ON "conversations"("last_message_at" DESC);

-- CreateIndex
CREATE INDEX "conversation_participants_user_id_idx" ON "conversation_participants"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "messages_idempotency_key_key" ON "messages"("idempotency_key");

-- CreateIndex
CREATE INDEX "messages_conversation_id_created_at_id_idx" ON "messages"("conversation_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "message_attachments_upload_id_key" ON "message_attachments"("upload_id");

-- CreateIndex
CREATE INDEX "message_attachments_message_id_idx" ON "message_attachments"("message_id");

-- CreateIndex
CREATE INDEX "notifications_recipient_id_read_created_at_idx" ON "notifications"("recipient_id", "read", "created_at" DESC);

-- CreateIndex
CREATE INDEX "notifications_recipient_id_type_idx" ON "notifications"("recipient_id", "type");

-- CreateIndex
CREATE UNIQUE INDEX "alerts_reference_key" ON "alerts"("reference");

-- CreateIndex
CREATE INDEX "alerts_patient_id_status_idx" ON "alerts"("patient_id", "status");

-- CreateIndex
CREATE INDEX "alerts_severity_status_created_at_idx" ON "alerts"("severity", "status", "created_at" DESC);

-- CreateIndex
CREATE INDEX "alerts_assigned_to_id_status_idx" ON "alerts"("assigned_to_id", "status");

-- CreateIndex
CREATE INDEX "alert_events_alert_id_created_at_idx" ON "alert_events"("alert_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "alert_photos_upload_id_key" ON "alert_photos"("upload_id");

-- CreateIndex
CREATE INDEX "alert_photos_alert_id_idx" ON "alert_photos"("alert_id");

-- CreateIndex
CREATE UNIQUE INDEX "profile_change_requests_upload_id_key" ON "profile_change_requests"("upload_id");

-- CreateIndex
CREATE INDEX "profile_change_requests_status_requested_at_idx" ON "profile_change_requests"("status", "requested_at");

-- CreateIndex
CREATE INDEX "profile_change_requests_user_id_requested_at_idx" ON "profile_change_requests"("user_id", "requested_at" DESC);

-- CreateIndex
CREATE INDEX "approval_records_subject_type_subject_id_decided_at_idx" ON "approval_records"("subject_type", "subject_id", "decided_at" DESC);

-- CreateIndex
CREATE INDEX "idempotency_keys_created_at_idx" ON "idempotency_keys"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_event_id_key" ON "outbox_events"("event_id");

-- CreateIndex
CREATE INDEX "outbox_events_published_at_id_idx" ON "outbox_events"("published_at", "id");

-- CreateIndex
CREATE INDEX "audit_logs_resource_resource_id_created_at_idx" ON "audit_logs"("resource", "resource_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "audit_logs_performed_by_id_created_at_idx" ON "audit_logs"("performed_by_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_government_id_upload_id_fkey" FOREIGN KEY ("government_id_upload_id") REFERENCES "uploads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_photo_upload_id_fkey" FOREIGN KEY ("photo_upload_id") REFERENCES "uploads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_tokens" ADD CONSTRAINT "device_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patients" ADD CONSTRAINT "patients_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patients" ADD CONSTRAINT "patients_photo_upload_id_fkey" FOREIGN KEY ("photo_upload_id") REFERENCES "uploads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_assignments" ADD CONSTRAINT "patient_assignments_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_assignments" ADD CONSTRAINT "patient_assignments_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_assignments" ADD CONSTRAINT "patient_assignments_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "family_links" ADD CONSTRAINT "family_links_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "family_links" ADD CONSTRAINT "family_links_family_user_id_fkey" FOREIGN KEY ("family_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "family_links" ADD CONSTRAINT "family_links_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "family_links" ADD CONSTRAINT "family_links_relationship_proof_upload_id_fkey" FOREIGN KEY ("relationship_proof_upload_id") REFERENCES "uploads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_plans" ADD CONSTRAINT "care_plans_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_plans" ADD CONSTRAINT "care_plans_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_plans" ADD CONSTRAINT "care_plans_cloned_from_id_fkey" FOREIGN KEY ("cloned_from_id") REFERENCES "care_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_plan_tasks" ADD CONSTRAINT "care_plan_tasks_care_plan_id_fkey" FOREIGN KEY ("care_plan_id") REFERENCES "care_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "visits" ADD CONSTRAINT "visits_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "visits" ADD CONSTRAINT "visits_caretaker_id_fkey" FOREIGN KEY ("caretaker_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "visits" ADD CONSTRAINT "visits_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "visits" ADD CONSTRAINT "visits_cancelled_by_id_fkey" FOREIGN KEY ("cancelled_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_updates" ADD CONSTRAINT "care_updates_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_updates" ADD CONSTRAINT "care_updates_caretaker_id_fkey" FOREIGN KEY ("caretaker_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_updates" ADD CONSTRAINT "care_updates_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_updates" ADD CONSTRAINT "care_updates_visit_id_fkey" FOREIGN KEY ("visit_id") REFERENCES "visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_update_tasks" ADD CONSTRAINT "care_update_tasks_care_update_id_fkey" FOREIGN KEY ("care_update_id") REFERENCES "care_updates"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_update_tasks" ADD CONSTRAINT "care_update_tasks_care_plan_task_id_fkey" FOREIGN KEY ("care_plan_task_id") REFERENCES "care_plan_tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_update_concerns" ADD CONSTRAINT "care_update_concerns_care_update_id_fkey" FOREIGN KEY ("care_update_id") REFERENCES "care_updates"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_update_photos" ADD CONSTRAINT "care_update_photos_care_update_id_fkey" FOREIGN KEY ("care_update_id") REFERENCES "care_updates"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_update_photos" ADD CONSTRAINT "care_update_photos_upload_id_fkey" FOREIGN KEY ("upload_id") REFERENCES "uploads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_doctor_id_fkey" FOREIGN KEY ("doctor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_uploaded_by_id_fkey" FOREIGN KEY ("uploaded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_upload_id_fkey" FOREIGN KEY ("upload_id") REFERENCES "uploads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_visit_records" ADD CONSTRAINT "doctor_visit_records_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_visit_records" ADD CONSTRAINT "doctor_visit_records_doctor_id_fkey" FOREIGN KEY ("doctor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_visit_attachments" ADD CONSTRAINT "doctor_visit_attachments_doctor_visit_id_fkey" FOREIGN KEY ("doctor_visit_id") REFERENCES "doctor_visit_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_visit_attachments" ADD CONSTRAINT "doctor_visit_attachments_upload_id_fkey" FOREIGN KEY ("upload_id") REFERENCES "uploads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "medical_records" ADD CONSTRAINT "medical_records_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "medical_records" ADD CONSTRAINT "medical_records_uploaded_by_id_fkey" FOREIGN KEY ("uploaded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "medical_records" ADD CONSTRAINT "medical_records_upload_id_fkey" FOREIGN KEY ("upload_id") REFERENCES "uploads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_last_message_sender_id_fkey" FOREIGN KEY ("last_message_sender_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_participants" ADD CONSTRAINT "conversation_participants_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_participants" ADD CONSTRAINT "conversation_participants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_attachments" ADD CONSTRAINT "message_attachments_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_attachments" ADD CONSTRAINT "message_attachments_upload_id_fkey" FOREIGN KEY ("upload_id") REFERENCES "uploads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_recipient_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_care_update_id_fkey" FOREIGN KEY ("care_update_id") REFERENCES "care_updates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_visit_id_fkey" FOREIGN KEY ("visit_id") REFERENCES "visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_reported_by_id_fkey" FOREIGN KEY ("reported_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_assigned_to_id_fkey" FOREIGN KEY ("assigned_to_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_resolved_by_id_fkey" FOREIGN KEY ("resolved_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_events" ADD CONSTRAINT "alert_events_alert_id_fkey" FOREIGN KEY ("alert_id") REFERENCES "alerts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_events" ADD CONSTRAINT "alert_events_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_photos" ADD CONSTRAINT "alert_photos_alert_id_fkey" FOREIGN KEY ("alert_id") REFERENCES "alerts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_photos" ADD CONSTRAINT "alert_photos_upload_id_fkey" FOREIGN KEY ("upload_id") REFERENCES "uploads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_change_requests" ADD CONSTRAINT "profile_change_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_change_requests" ADD CONSTRAINT "profile_change_requests_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_change_requests" ADD CONSTRAINT "profile_change_requests_upload_id_fkey" FOREIGN KEY ("upload_id") REFERENCES "uploads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_records" ADD CONSTRAINT "approval_records_decided_by_id_fkey" FOREIGN KEY ("decided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settings" ADD CONSTRAINT "settings_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_performed_by_id_fkey" FOREIGN KEY ("performed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ===== prisma/sql/extra.sql =====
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
-- one non-rejected update per visit (a rejected one can be resubmitted)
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
  ON care_updates (visit_id) WHERE visit_id IS NOT NULL AND status <> 'rejected';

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

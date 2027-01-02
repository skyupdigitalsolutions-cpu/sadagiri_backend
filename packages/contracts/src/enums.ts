export const USER_ROLES = ['super_admin', 'admin', 'caretaker', 'nurse', 'doctor', 'family'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const ADMIN_ROLES: readonly UserRole[] = ['super_admin', 'admin'];

/** `locked` is temporary (30 min after too many sign-in attempts, see lockUntil); sign-in returns ACCOUNT_LOCKED. */
export const ACCOUNT_STATUSES = ['active', 'pending_approval', 'rejected', 'deactivated', 'locked'] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export const PATIENT_STATUSES = ['active', 'inactive', 'discharged'] as const;
export type PatientStatus = (typeof PATIENT_STATUSES)[number];

export const GENDERS = ['male', 'female', 'other'] as const;
export type Gender = (typeof GENDERS)[number];

export const VISIT_STATUSES = ['scheduled', 'in_progress', 'completed', 'cancelled', 'missed'] as const;
export type VisitStatus = (typeof VISIT_STATUSES)[number];

/** `draft` exists only on the caretaker's phone; the API never stores or returns drafts. */
export const CARE_UPDATE_STATUSES = ['draft', 'pending_approval', 'approved', 'rejected'] as const;
export type CareUpdateStatus = (typeof CARE_UPDATE_STATUSES)[number];
/** visit: the final visit report (vitals, food, notes; ends the visit). task: one care plan task sent on its own (ADR 0017). */
export const CARE_UPDATE_KINDS = ['visit', 'task'] as const;
export type CareUpdateKind = (typeof CARE_UPDATE_KINDS)[number];

export const TASK_CATEGORIES = ['personal_care', 'food_nutrition', 'mobility', 'medication', 'vitals'] as const;
export type TaskCategory = (typeof TASK_CATEGORIES)[number];

export const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const ALERT_STATUSES = ['open', 'assigned', 'in_progress', 'resolved', 'closed'] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

export const PRESCRIPTION_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type PrescriptionStatus = (typeof PRESCRIPTION_STATUSES)[number];

export const CARE_PLAN_STATUSES = ['active', 'draft', 'completed', 'archived'] as const;
export type CarePlanStatus = (typeof CARE_PLAN_STATUSES)[number];

export const RELATIONSHIPS = ['son', 'daughter', 'spouse', 'sibling', 'grandchild', 'parent', 'relative', 'guardian', 'other'] as const;

export const GOV_ID_TYPES = ['aadhaar', 'pan', 'driving_licence'] as const;
export type GovIdType = (typeof GOV_ID_TYPES)[number];

export const STAFF_ROLES = ['caretaker', 'nurse', 'doctor'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const TASK_FREQUENCIES = ['every_visit', 'daily', 'weekly', 'as_needed'] as const;
export type TaskFrequency = (typeof TASK_FREQUENCIES)[number];

export const REJECTION_CATEGORIES = ['incomplete_tasks', 'incorrect_information', 'missing_details', 'other'] as const;
export type RejectionCategory = (typeof REJECTION_CATEGORIES)[number];

/* ---------- Uploads ---------- */
/** POST /uploads `context` field: decides allowed types, size limit and who may attach the file (spec 6.10). */
export const UPLOAD_CONTEXTS = [
  'care_update_photo', // JPEG/PNG ≤ 5 MB, up to 5 per care update
  'emergency_photo', // JPEG/PNG ≤ 5 MB, up to 5 per report
  'id_document', // JPEG/PNG/PDF ≤ 10 MB (staff and family registration)
  'relationship_proof', // JPEG/PNG/PDF ≤ 10 MB (family registration)
  'profile_photo', // JPEG/PNG ≤ 5 MB, at least 200 × 200 px
  'prescription', // JPEG/PNG/PDF ≤ 10 MB, 1 per prescription
  'medical_record', // JPEG/PNG/PDF ≤ 10 MB (admin, doctor)
  'doctor_visit_attachment', // JPEG/PNG/PDF ≤ 10 MB, up to 5 per visit record
  'message_attachment', // JPEG/PNG/PDF ≤ 10 MB, up to 3 per message
] as const;
export type UploadContext = (typeof UPLOAD_CONTEXTS)[number];

/* ---------- Notifications ---------- */
/** Detailed notification types (Notification.type). The database enum mirrors this list. */
export const NOTIFICATION_TYPES = [
  'care_update_submitted',
  'care_update_approved',
  'care_update_rejected',
  'visit_scheduled',
  'visit_reminder',
  'visit_started',
  'visit_completed',
  'visit_cancelled',
  'visit_missed',
  'schedule_changed',
  'prescription_submitted',
  'prescription_approved',
  'prescription_rejected',
  'record_published',
  'new_message',
  'emergency_reported',
  'emergency_assigned',
  'concern_raised',
  'concern_resolved',
  'registration_pending',
  'account_approved',
  'account_rejected',
  'access_removed',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
/** Tabs / filter groups (GET /notifications?category=). */
export const NOTIFICATION_CATEGORIES = ['approvals', 'visits', 'messages', 'alerts', 'account'] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];
export const NOTIFICATION_CATEGORY: Record<NotificationType, NotificationCategory> = {
  care_update_submitted: 'approvals',
  care_update_approved: 'approvals',
  care_update_rejected: 'approvals',
  prescription_submitted: 'approvals',
  prescription_approved: 'approvals',
  prescription_rejected: 'approvals',
  record_published: 'approvals',
  registration_pending: 'approvals',
  visit_scheduled: 'visits',
  visit_reminder: 'visits',
  visit_started: 'visits',
  visit_completed: 'visits',
  visit_cancelled: 'visits',
  schedule_changed: 'visits',
  visit_missed: 'alerts',
  emergency_reported: 'alerts',
  emergency_assigned: 'alerts',
  concern_raised: 'alerts',
  concern_resolved: 'alerts',
  new_message: 'messages',
  account_approved: 'account',
  account_rejected: 'account',
  access_removed: 'account',
};

export const REPORT_TYPES = ['patient_summary', 'caretaker_activity', 'pending_approvals', 'doctor_visits', 'prescription_history', 'incidents', 'attendance'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];
export type Relationship = (typeof RELATIONSHIPS)[number];

export const ACTIVITY_TYPES = [
  'care_update_submitted',
  'care_update_approved',
  'care_update_rejected',
  'visit_checked_in',
  'visit_completed',
  'visit_missed',
  'concern_reported',
  'family_registered',
  'caretaker_registered',
  'prescription_uploaded',
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

/** Indian states and union territories (address.state enum). */
export const INDIAN_STATES = [
  'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh', 'Goa', 'Gujarat', 'Haryana',
  'Himachal Pradesh', 'Jharkhand', 'Karnataka', 'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur',
  'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana',
  'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal', 'Andaman and Nicobar Islands', 'Chandigarh',
  'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry',
] as const;
export type IndianState = (typeof INDIAN_STATES)[number];

export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'INVALID_CREDENTIALS',
  'PENDING_APPROVAL',
  'ACCOUNT_DEACTIVATED',
  'ACCOUNT_REJECTED',
  'ACCOUNT_LOCKED',
  'INVALID_OTP',
  'OTP_EXPIRED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'DUPLICATE_PATIENT',
  'DUPLICATE_MOBILE',
  'DUPLICATE_NAME',
  'FAMILY_LIMIT_REACHED',
  'VISIT_OVERLAP',
  'ALREADY_PROCESSED',
  'VERSION_CONFLICT',
  'PATIENT_LINKED',
  'DUPLICATE_EMAIL',
  'DUPLICATE_ID',
  'OTP_LIMIT',
  'INVALID_DATE_RANGE',
  'SAME_PASSWORD',
  'WRONG_PASSWORD',
  'ACCESS_REVOKED',
  'MAINTENANCE',
  'DUPLICATE_REGISTRATION',
  'VISIT_CLOSED',
  'APP_UPDATE_REQUIRED',
  'RATE_LIMITED',
  'DOCUMENTS_MISSING',
  // Caretaker sign-in location (ADR 0016), all 403
  'LOCATION_REQUIRED',
  'LOCATION_MOCKED',
  'LOCATION_INACCURATE',
  'LOCATION_NOT_LOCKED',
  'LOCATION_OUTSIDE',
  'NETWORK_ERROR',
  'TIMEOUT',
  'SERVER_ERROR',
  'UNKNOWN',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** The sign-in location errors: the apps show the location screens for these, never "session expired". */
export const LOCATION_ERROR_CODES = ['LOCATION_REQUIRED', 'LOCATION_MOCKED', 'LOCATION_INACCURATE', 'LOCATION_NOT_LOCKED', 'LOCATION_OUTSIDE'] as const satisfies readonly ErrorCode[];
export type LocationErrorCode = (typeof LOCATION_ERROR_CODES)[number];

/** Caretaker location checks: at sign-in, or the first refresh of each India calendar day. */
export const LOGIN_CHECK_KINDS = ['sign_in', 'daily'] as const;
export type LoginCheckKind = (typeof LOGIN_CHECK_KINDS)[number];
/** What a check decided. `locked` = the place was locked by this check; `allowed_by_admin` = the one-day exception. */
export const LOGIN_CHECK_RESULTS = ['passed', 'locked', 'outside', 'inaccurate', 'mocked', 'allowed_by_admin'] as const;
export type LoginCheckResult = (typeof LOGIN_CHECK_RESULTS)[number];

/**
 * Documents an applicant uploads with their registration, which an admin opens before approving
 * (GET /family-members/:id/documents/:kind, GET /caretakers/:id/documents/:kind).
 * Family: government ID + proof of relationship. Caretaker, nurse, doctor: government ID.
 */
export const ACCOUNT_DOCUMENT_KINDS = ['id_document', 'relationship_proof'] as const;
export type AccountDocumentKind = (typeof ACCOUNT_DOCUMENT_KINDS)[number];

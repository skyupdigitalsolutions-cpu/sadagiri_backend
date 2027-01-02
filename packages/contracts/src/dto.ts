import type { AccountStatus, AlertStatus, Gender, GovIdType, PatientStatus, Relationship, RejectionCategory, ReportType, Severity, StaffRole, TaskCategory, TaskFrequency } from './enums';
import type { Address, EmergencyContact, Id, IsoDate, SessionUser } from './entities';
import type { PageQuery } from './envelope';

/* ---------- Auth ---------- */
/**
 * A location reading sent by the care app at sign-in and with the first refresh of each day (caretakers only).
 * `accuracy` is the reading's radius in metres; `mocked` is what the phone reports about fake-location apps.
 */
export interface LoginLocation {
  lat: number;
  lng: number;
  accuracy?: number | null;
  mocked?: boolean;
}
export interface LoginRequest {
  mobile: string;
  password: string;
  rememberMe: boolean;
  /** Caretakers: required (LOCATION_REQUIRED without it). Ignored for other roles. */
  location?: LoginLocation;
  /** Caretakers with no locked place yet: true locks this reading as the place they work at. Ignored once locked. */
  lockLocation?: boolean;
}
/** POST /auth/refresh-token. location/lockLocation: a caretaker's first refresh of the day (India date). */
export interface RefreshRequest {
  refreshToken?: string;
  location?: LoginLocation;
  lockLocation?: boolean;
}
export interface LoginResponse {
  token: string;
  refreshToken: string;
  expiresIn: number;
  user: SessionUser;
}
export interface RefreshResponse {
  token: string;
  refreshToken: string;
  expiresIn: number;
  user: SessionUser;
}
export interface ForgotPasswordRequest {
  mobile: string;
}
/** Same answer whether or not the number exists (no account enumeration). */
export interface ForgotPasswordResponse {
  message: string;
  /** Seconds until the code expires (600). */
  expiresIn: number;
  /** "+91 98••• ••210" — shown by the mobile apps. */
  maskedMobile: string;
  /** Seconds before another code may be requested (60). */
  resendIn: number;
}
export interface VerifyOtpRequest {
  mobile: string;
  otp: string;
}
export interface VerifyOtpResponse {
  resetToken: string;
  expiresIn: number;
}
export interface ResetPasswordRequest {
  resetToken: string;
  newPassword: string;
  confirmPassword: string;
}
/** PUT /users/me/change-password — other sessions are signed out; this one stays signed in. */
export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

/* ---------- Messages ---------- */
/** A file already sent to POST /uploads (context `message_attachment`). */
export interface MessageAttachmentInput {
  fileId: Id;
  name: string;
  type: string;
  size: number;
}
export interface SendMessageRequest {
  body: string;
  attachments?: MessageAttachmentInput[];
}
export interface StartConversationRequest {
  participantId: Id;
}

/* ---------- Dashboard ---------- */
export interface DashboardStats {
  totalPatients: number;
  activeCaretakers: number;
  activeFamilyAccounts: number;
  todayScheduledVisits: number;
  todayCompletedVisits: number;
  ongoingVisits: number;
  pendingApprovals: number;
  openConcerns: number;
  /** Extras used by the dashboard design */
  newPatientsThisMonth?: number;
  caretakersAwaitingApproval?: number;
  oldestPendingApprovalMinutes?: number;
  criticalConcerns?: number;
  familiesAwaitingApproval?: number;
  prescriptionsPending?: number;
  unreadMessages?: number;
  /** Optional 7-point daily series for stat-tile sparklines (oldest first). */
  trends?: Partial<Record<'patients' | 'caretakers' | 'approvals' | 'alerts' | 'completed' | 'ongoing', number[]>>;
}
export interface VisitChartPoint {
  date: string;
  scheduled: number;
  completed: number;
}
export interface ApprovalChartPoint {
  week: string;
  approved: number;
  rejected: number;
  pending: number;
}
export interface TaskCompletion {
  completed: number;
  total: number;
  byCategory: Array<{ category: string; count: number }>;
}

/* ---------- Patients ---------- */
export interface PatientListQuery extends PageQuery {
  status?: PatientStatus | 'all';
  hasCarePlan?: 'with' | 'without' | 'all';
  hasFamily?: 'linked' | 'not_linked' | 'all';
}
export interface PatientUpsertRequest {
  name: string;
  dateOfBirth: string;
  gender: Gender;
  contactNumber: string;
  address: Address;
  emergencyContact: EmergencyContact;
  medicalConditions?: string;
  allergies?: string;
  /** PUT only: the `version` of the PatientDetail being edited (optimistic locking). */
  version?: number;
}
export interface CheckMobileResponse {
  available: boolean;
}
export interface CheckDuplicateResponse {
  duplicate: boolean;
  match?: { _id: string; name: string; dateOfBirth: IsoDate } | null;
}

/* ---------- Staff ---------- */
export interface StaffListQuery extends PageQuery {
  status?: AccountStatus | 'all';
  designation?: StaffRole | 'all';
}
export interface StaffCreateRequest {
  name: string;
  designation: StaffRole;
  mobile: string;
  email?: string;
  address: string;
  govIdType: GovIdType;
  govIdNumber: string;
  qualification?: string;
  specialization?: string;
  registrationNumber?: string;
  autoPassword: boolean;
  password?: string;
  idDocumentFileId?: string;
  photoFileId?: string;
}

/* ---------- Families ---------- */
export interface FamilyListQuery extends PageQuery {
  status?: AccountStatus | 'all';
  relationship?: Relationship | 'all';
}
export interface FamilyCreateRequest {
  name: string;
  mobile: string;
  relationship: Relationship;
  govIdType: GovIdType;
  govIdNumber: string;
  patientId: string;
  relationshipProofFileId?: string;
  autoPassword: boolean;
}

/* ---------- Care plans ---------- */
export interface CarePlanUpsertRequest {
  name: string;
  description: string;
  patientId: string;
  startDate: string;
  endDate?: string | null;
  doctorInstructions?: string;
  tasks: Array<{ title: string; category: TaskCategory; frequency: TaskFrequency; required: boolean; instructions?: string }>;
}

/* ---------- Visits ---------- */
export interface VisitCreateRequest {
  patientId: string;
  caretakerId: string;
  date: string;
  startTime: string;
  endTime: string;
  recurring?: { frequency: 'daily' | 'weekdays' | 'weekly'; until: string } | null;
  notes?: string;
}
export interface VisitConflict {
  conflict: boolean;
  visit?: { _id: string; patient: string; start: string; end: string } | null;
}

/* ---------- Approvals ---------- */
/** Reject a care update: both are required (the caretaker sees them when fixing the update). */
export interface RejectRequest {
  /** 10–1000 characters. */
  reason: string;
  category: RejectionCategory;
}

/* ---------- Alerts ---------- */
/** GET /alerts/:id/assignees: an active admin, or a doctor / nurse currently assigned to the alert's patient. */
export interface AlertAssignee {
  _id: string;
  name: string;
  role: 'super_admin' | 'admin' | 'doctor' | 'nurse';
}
export interface AlertListQuery extends PageQuery {
  severity?: Severity | 'all';
  status?: AlertStatus | 'all' | 'active';
}

/* ---------- Reports ---------- */
export interface ReportQuery {
  type: ReportType;
  startDate: string;
  endDate: string;
  patientId?: string;
  caretakerId?: string;
  doctorId?: string;
  severity?: string;
}
export interface ReportResult {
  type: ReportType;
  generatedAt: string;
  summary: Array<{ key: string; value: number | string; unit?: string }>;
  columns: Array<{ key: string; label: string; align?: 'left' | 'right' | 'center'; kind?: 'text' | 'number' | 'date' | 'percent' | 'status' }>;
  rows: Array<Record<string, string | number | null>>;
  chart?: Array<{ label: string; a: number; b?: number }>;
}

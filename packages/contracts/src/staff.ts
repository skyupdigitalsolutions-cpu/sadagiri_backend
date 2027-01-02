/**
 * Care team mobile app (caretaker · nurse · doctor) contracts.
 * Every endpoint is scoped by the backend to the signed-in staff member: assigned patients and own
 * visits only. Anything outside that scope returns 404 (never 403), so the app cannot probe for records.
 */
import type { CareTask, CareUpdate, Id, IsoDate, Prescription, Ref, VitalsRecord } from './entities';
import type { AlertStatus, CareUpdateKind, CareUpdateStatus, GovIdType, Gender, Severity, StaffRole, TaskCategory, UserRole, VisitStatus } from './enums';

/* ---------- Registration (self sign-up, admin approval) ---------- */
export interface StaffRegisterRequest {
  role: StaffRole;
  fullName: string;
  mobile: string;
  address: string;
  govIdType: GovIdType;
  govIdNumber: string;
  govIdFileId: Id;
  photoFileId?: Id | null;
  password: string;
  doctor?: { registrationNumber: string; specialization: string; clinic?: string };
  nurse?: { qualification: string; specialization?: string };
  caretaker?: { qualification?: string; experience?: string };
}
export type RegistrationState = 'pending_approval' | 'approved' | 'rejected';
/** GET /auth/registration-status?mobile= — used by the care team app and the family mobile app. */
export interface RegistrationStatus {
  status: RegistrationState;
  role: StaffRole | 'family';
  fullName: string;
  /** Family requests only: the patient they asked to be linked to. */
  patientName?: string | null;
  submittedAt: IsoDate;
  reviewedAt?: IsoDate | null;
  /** Shown to the applicant when rejected. */
  reason?: string | null;
}
/** POST /auth/register/staff */
export interface StaffRegisterResponse {
  registrationId: Id;
  status: RegistrationState;
  submittedAt: IsoDate;
}
/** POST /uploads (multipart: `file`, `context`) response. The fileId is what forms send afterwards. */
export interface UploadedFile {
  fileId: Id;
  url: string;
  thumbnailUrl?: string | null;
  name: string;
  type: string;
  size: number;
}

/* ---------- App configuration ---------- */
export interface AppConfig {
  /** Versions below this must update before continuing ("App update required"). */
  minVersion: string;
  latestVersion: string;
  /** Location check-in is optional and configured by admin. */
  checkIn: { gpsEnabled: boolean; radiusMeters: number };
  contacts: { adminDesk: string; helpline: string; emergency: string };
}

/* ---------- Visits ---------- */
export interface StaffVisit {
  _id: Id;
  patient: Ref & { area: string };
  start: IsoDate;
  end: IsoDate;
  status: VisitStatus;
  checkInAt: IsoDate | null;
  checkOutAt: IsoDate | null;
  /** Tasks done / total, while in progress. */
  progress?: { done: number; total: number } | null;
  /** Care update linked to this visit, if one was submitted. */
  careUpdate?: { _id: Id; status: CareUpdate['status'] } | null;
}
export type VisitScope = 'today' | 'week' | 'past';
export interface StaffVisitQuery {
  scope: VisitScope;
  status?: VisitStatus | 'all';
  q?: string;
  page?: number;
  limit?: number;
}
export interface StaffPatientSummary {
  _id: Id;
  name: string;
  patientCode: string;
  age: number;
  gender: Gender;
  address: string;
  area: string;
  location: { lat: number; lng: number } | null;
  /** "Know before you go": allergies, conditions, mobility notes. */
  alerts: string;
  conditionSummary: string;
}
export interface StaffVisitDetail {
  visit: StaffVisit;
  patient: StaffPatientSummary;
  tasks: CareTask[];
  carePlan: Ref | null;
  assignedDoctor: (Ref & { mobile: string; specialization?: string }) | null;
  /** Tasks of this visit already sent on their own (ADR 0017), so the ticks survive a restart or another phone. */
  taskUpdates: StaffTaskUpdate[];
}
/** One task sent on its own: its care update and where it stands. */
export interface StaffTaskUpdate {
  taskId: Id;
  careUpdateId: Id;
  status: CareUpdateStatus;
  version: number;
  /** Admin's reason when it needs changes. */
  reason: string | null;
  submittedAt: IsoDate;
  photos: number;
  /** The caretaker said "I did not do this task" after a rejection. */
  withdrawn: boolean;
}
export interface GeoPoint {
  lat: number;
  lng: number;
  accuracy?: number | null;
}
export interface CheckInRequest {
  at: IsoDate;
  location?: GeoPoint | null;
}
export interface CheckInResponse {
  at: IsoDate;
  withinRadius: boolean | null;
  distanceMeters: number | null;
}

/* ---------- Home ---------- */
export interface StaffHome {
  stats: { completed: number; pending: number; upcoming: number };
  currentVisit: StaffVisit | null;
  todayVisits: StaffVisit[];
  /** Own rejected updates (withdrawn tasks left out). task: the task's title for kind task. */
  needsChanges: Array<{ _id: Id; kind: CareUpdateKind; task?: string; patient: Ref; visitDate: IsoDate; reason: string | null }>;
  unread: { messages: number; notifications: number };
}
export interface DoctorHome {
  openEmergencies: Array<{ _id: Id; patient: Ref & { area: string }; reportedBy: Ref & { role: UserRole; mobile: string }; createdAt: IsoDate; title: string }>;
  todayVisits: Array<{ _id: Id; patient: Ref & { area: string }; at: IsoDate; reason: string }>;
  upcoming: Array<{ _id: Id; patient: Ref; at: IsoDate; reason: string }>;
  prescriptions: { thisMonth: number; pending: number; needsCorrection: number };
  unread: { messages: number; notifications: number };
}

/* ---------- Care update submission ---------- */
export const MEAL_INTAKE = ['all', 'most', 'half', 'little', 'none'] as const;
export type MealIntake = (typeof MEAL_INTAKE)[number];
export const MOBILITY_ACTIVITIES = ['walk_indoor', 'walk_outdoor', 'chair_exercise', 'bed_exercise', 'physio', 'repositioned', 'rested'] as const;
export type MobilityActivity = (typeof MOBILITY_ACTIVITIES)[number];

export interface CareUpdateSubmitRequest {
  visitId: Id;
  tasks: Array<{ taskId: Id; title: string; category: TaskCategory; done: boolean }>;
  vitals: VitalsRecord;
  nutrition: { meals: Array<{ meal: 'breakfast' | 'lunch' | 'snack' | 'dinner'; intake: MealIntake | null; note?: string }>; waterGlasses: number };
  mobility: { activities: MobilityActivity[]; note?: string };
  notes: string;
  photoIds: Id[];
  concern: { severity: Severity; description: string } | null;
  checkInAt: IsoDate | null;
  checkOutAt: IsoDate;
  /** When the caretaker last changed the draft on the phone (offline conflict check). */
  clientUpdatedAt: IsoDate;
}
/** Correct & resubmit after admin rejection. 409 VERSION_CONFLICT if the server copy moved on. */
export interface CareUpdateResubmitRequest extends Omit<CareUpdateSubmitRequest, 'visitId'> {
  baseVersion: number;
}
export interface StaffCareUpdate extends CareUpdate {
  nutrition?: CareUpdateSubmitRequest['nutrition'];
  mobility?: CareUpdateSubmitRequest['mobility'];
  /** Task ids from the plan, so a rejected update can be reopened for correction. */
  taskIds?: Id[];
  /** Task updates: set when the caretaker withdrew it ("I did not do this task"). */
  withdrawnAt?: IsoDate | null;
}

/**
 * One care plan task sent on its own while the visit runs (ADR 0017). Does not end the visit. Title and category
 * come from the plan. Photos are optional (0–3); note up to 500 characters.
 */
export interface CareUpdateTaskSubmitRequest {
  visitId: Id;
  taskId: Id;
  photoIds: Id[];
  note?: string;
  /** When the task was done (ticked). */
  completedAt: IsoDate;
  clientUpdatedAt: IsoDate;
}
/** Fix and send again a rejected (or withdrawn) task update. Earlier photos stay; at most 3 in total. */
export interface CareUpdateTaskResubmitRequest {
  photoIds: Id[];
  note?: string;
  completedAt: IsoDate;
  clientUpdatedAt: IsoDate;
  baseVersion: number;
}

/* ---------- Emergency ---------- */
export interface EmergencyReportRequest {
  patientId: Id;
  visitId?: Id | null;
  severity: Severity;
  description: string;
  photoIds: Id[];
  location?: GeoPoint | null;
}
export interface EmergencyReportResponse {
  alertId: Id;
  reference: string;
  createdAt: IsoDate;
  notified: Array<Ref & { role: UserRole }>;
}
/** GET /alerts/:id for the care team (an emergency they reported or were notified of). */
export interface StaffAlertDetail {
  _id: Id;
  reference: string;
  title: string;
  description: string;
  severity: Severity;
  status: AlertStatus;
  createdAt: IsoDate;
  reportedBy: { name: string; role: UserRole; mobile: string };
  patient: { _id: Id; name: string; area: string; address: string };
}

/* ---------- Patients (assigned only) ---------- */
export interface AssignedPatient {
  _id: Id;
  name: string;
  patientCode: string;
  age: number;
  gender: Gender;
  area: string;
  conditionSummary: string;
  hasActivePlan: boolean;
  nextVisitAt: IsoDate | null;
  hasOpenAlert: boolean;
}
export interface StaffPatientProfile {
  patient: StaffPatientSummary & { bloodGroup?: string; emergencyContact: { name: string; phone: string; relationship: string } };
  carePlan: { _id: Id; name: string; startDate: IsoDate; endDate: IsoDate | null; doctorInstructions?: string; tasks: CareTask[] } | null;
  careTeam: Array<Ref & { role: UserRole; mobile?: string }>;
  recentVisits: Array<{ _id: Id; at: IsoDate; by: Ref & { role: UserRole }; status: VisitStatus; summary?: string }>;
}

/* ---------- Doctor ---------- */
export interface DoctorVisitRequest {
  patientId: Id;
  visitAt: IsoDate;
  reason: string;
  notes: string;
  followUpDate: string;
  attachmentIds: Id[];
}
export interface DoctorVisitRecord extends Omit<DoctorVisitRequest, 'patientId' | 'attachmentIds'> {
  _id: Id;
  patient: Ref;
  doctor: Ref;
  attachments: Array<{ _id: Id; name: string; url: string; type: string }>;
  createdAt: IsoDate;
}
/**
 * POST /prescriptions (doctor, or admin on a doctor's behalf) and PUT /prescriptions/:id (doctor's correction).
 * Send `medicines`, `medicationDetails` or both. `doctorId` is required from admin and ignored from a doctor.
 */
export interface PrescriptionCreateRequest {
  patientId: Id;
  prescribedOn: string;
  /** fileId from POST /uploads (context `prescription`). */
  fileId: Id;
  medicationDetails?: string;
  medicines?: Prescription['medicines'];
  diagnosis?: string;
  notes?: string;
  doctorId?: Id;
}
/** The care team app's name for the same body. */
export type PrescriptionUploadRequest = PrescriptionCreateRequest;
export interface StaffPrescription extends Prescription {
  medicationDetails: string;
  version: number;
  /** Trusted doctors publish straight to the family (admin setting per doctor). */
  publishedDirectly?: boolean;
}

/* ---------- Profile ---------- */
export interface StaffProfile {
  _id: Id;
  fullName: string;
  role: StaffRole;
  mobile: string;
  address: string;
  photoUrl: string | null;
  approvedAt: IsoDate | null;
  govId: { type: GovIdType; last4: string };
  qualification?: string;
  experience?: string;
  specialization?: string;
  registrationNumber?: string;
  clinic?: string;
  trustedPublisher?: boolean;
  stats: { visitsThisMonth: number; updatesApproved: number; patients: number };
  pendingChange: ProfileChangeRequest | null;
}
export const PROFILE_CHANGE_FIELDS = ['mobile', 'address', 'qualification', 'photo'] as const;
export type ProfileChangeField = (typeof PROFILE_CHANGE_FIELDS)[number];
export interface ProfileChangeRequest {
  _id?: Id;
  field: ProfileChangeField;
  value: string;
  fileId?: Id | null;
  status?: 'pending' | 'approved' | 'rejected';
  requestedAt?: IsoDate;
}
export interface DeviceRegistration {
  token: string;
  platform: 'ios' | 'android' | 'web';
  deviceName?: string | null;
  appVersion: string;
}

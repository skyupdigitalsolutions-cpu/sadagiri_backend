/**
 * Contracts for the Patient & Family web/mobile apps.
 * Family endpoints return the same entity shapes as the admin API, already scoped by the backend
 * to the one linked patient and to approved / family-visible fields only.
 */
import type { Gender, Relationship, GovIdType, Severity, TaskCategory, StaffRole } from './enums';
import type { CareUpdate, Id, IsoDate, Ref, Visit } from './entities';

export interface FamilyPatient {
  _id: Id;
  name: string;
  patientCode: string;
  dateOfBirth: IsoDate;
  gender: Gender;
  photoUrl?: string | null;
}

export interface FamilyDashboard {
  patient: FamilyPatient;
  nextVisit: Visit | null;
  latestCareUpdate: CareUpdate | null;
  unreadMessages: { count: number; latest: { conversationId: Id; sender: string; body: string; at: IsoDate } | null };
  activeAlerts: Array<{ _id: Id; severity: Severity; title: string; description: string; reportedAt: IsoDate }>;
}

export interface CareTimelineQuery {
  page?: number;
  limit?: number;
  startDate?: string;
  endDate?: string;
  /** Comma-separated task categories */
  category?: string;
}

export interface VisitCalendarDay {
  date: string;
  count: number;
  statuses: string[];
}

export type MedicalRecordType = 'lab_report' | 'discharge_summary' | 'care_plan' | 'other';
export const MEDICAL_RECORD_TYPES: readonly MedicalRecordType[] = ['lab_report', 'discharge_summary', 'care_plan', 'other'];

export interface MedicalRecord {
  _id: Id;
  title: string;
  type: MedicalRecordType;
  uploadedBy: Ref & { role: 'admin' | 'doctor' };
  fileName: string;
  fileType: string;
  fileSize: number;
  uploadDate: IsoDate;
}

/** POST /medical-records (admin). Records are published to the family as soon as they are uploaded. */
export interface MedicalRecordCreateRequest {
  patientId: Id;
  /** 2–200 characters. */
  title: string;
  type: MedicalRecordType;
  /** fileId from POST /uploads (context `medical_record`). */
  fileId: Id;
}

export interface SignedUrl {
  signedUrl: string;
  expiresIn: number;
  fileName: string;
  contentType: string;
}

export interface CareTeam {
  caretakers: Array<{ _id: Id; name: string; designation: Exclude<StaffRole, 'doctor'>; photoUrl?: string | null; status: 'active' | 'on_leave'; assignedSince: IsoDate; canMessage: boolean }>;
  doctors: Array<{ _id: Id; name: string; specialization: string; registrationNumber: string; photoUrl?: string | null; canMessage: boolean }>;
  primaryContact: { name: string; phone: string; available: string } | null;
}

export interface FamilyReport {
  reportType: 'patient_summary';
  patient: Ref;
  dateRange: { startDate: string; endDate: string };
  generatedAt: IsoDate;
  summary: { totalVisits: number; completedVisits: number; missedVisits: number; cancelledVisits: number; totalCareUpdates: number; concernsRaised: number; prescriptionsIssued: number };
  records: Array<{
    date: string;
    caretaker: string;
    tasksCompleted: TaskCategory[];
    notesSummary: string;
    vitals: { temperature?: number; bloodPressure?: string; pulse?: number; spO2?: number } | null;
  }>;
}

export interface FamilyNotificationPreferences {
  careUpdates: boolean;
  visitReminders: boolean;
  prescriptions: boolean;
  messages: boolean;
  email: boolean;
}

export interface PatientSearchResult {
  _id: Id;
  name: string;
  age: number;
  hasLinkedFamily: boolean;
}

export interface FamilyRegisterRequest {
  fullName: string;
  mobile: string;
  email?: string;
  relationship: Relationship;
  governmentIdType: GovIdType;
  governmentIdNumber: string;
  /** fileId from POST /uploads (context `id_document`). */
  idDocumentFileId: string;
  /** fileId from POST /uploads (context `relationship_proof`). */
  relationshipProofFileId: string;
  patientId: string;
  password: string;
  confirmPassword: string;
}

/** POST /auth/register — the account waits for admin approval. */
export interface FamilyRegisterResponse {
  _id: Id;
  fullName: string;
  accountStatus: 'pending_approval';
  message: string;
}

export interface FamilyProfile {
  _id: Id;
  fullName: string;
  mobile: string;
  email?: string;
  relationship: Relationship;
  linkedPatient: Ref;
  accountStatus: 'active' | 'deactivated';
  memberSince: IsoDate;
}

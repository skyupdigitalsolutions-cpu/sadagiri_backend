import type {
  AccountDocumentKind,
  AccountStatus,
  GovIdType,
  RejectionCategory,
  StaffRole,
  TaskFrequency,
  ActivityType,
  AlertStatus,
  CarePlanStatus,
  CareUpdateKind,
  CareUpdateStatus,
  Gender,
  PatientStatus,
  PrescriptionStatus,
  NotificationType,
  NotificationCategory,
  Relationship,
  Severity,
  TaskCategory,
  UserRole,
  VisitStatus,
  LoginCheckKind,
  LoginCheckResult,
} from './enums';

export type Id = string;
export type IsoDate = string;

export interface Ref {
  _id: Id;
  name: string;
}

export interface Address {
  street: string;
  city: string;
  state: string;
  pinCode: string;
}

export interface EmergencyContact {
  name: string;
  number: string;
}

export interface SessionUser {
  _id: Id;
  fullName: string;
  role: UserRole;
  mobile: string;
  email?: string;
  accountStatus: AccountStatus;
  linkedPatient?: { _id: Id; fullName: string } | null;
  avatarUrl?: string | null;
  /** Caretakers only: their sign-in location state (ADR 0016). Never the coordinates. */
  loginLocation?: SessionLoginLocation | null;
}

export interface SessionLoginLocation {
  /** The rule applies today: admin has it switched on and no one-day exception is active. */
  required: boolean;
  /** When the caretaker locked their place; null = not locked yet. */
  lockedAt: IsoDate | null;
  /** India date ("YYYY-MM-DD") of this session's last passed check; a new day needs a new check. */
  checkedOn: string | null;
}

export interface PatientListItem {
  _id: Id;
  patientCode: string;
  name: string;
  dateOfBirth: IsoDate;
  gender: Gender;
  contactNumber: string;
  address: Address;
  emergencyContact: EmergencyContact;
  assignedCaretaker: (Ref & { role?: UserRole }) | null;
  activeCarePlan: Ref | null;
  familyLinked: boolean;
  status: PatientStatus;
  hasOpenAlert?: boolean;
  createdAt: IsoDate;
}

export interface FamilyLink {
  _id: Id;
  name: string;
  relationship: Relationship;
  mobile: string;
  status: AccountStatus;
}

export interface PatientDetail extends PatientListItem {
  medicalConditions?: string;
  allergies?: string;
  bloodGroup?: string;
  careTeam: Array<Ref & { role: UserRole; note?: string; onLeaveUntil?: IsoDate | null }>;
  family: FamilyLink[];
  visitCount: number;
  lastVisitAt: IsoDate | null;
  nextVisitAt: IsoDate | null;
  /** Send back with PUT /patients/:id; a stale value → 409 VERSION_CONFLICT. */
  version: number;
}

/** GET /patients/lookup: patient picker in admin forms. */
export interface PatientOption {
  _id: Id;
  name: string;
  patientCode: string;
  /** Name of the linked (or pending) family member. */
  family: string | null;
  caretakers: Array<Ref & { role: UserRole }>;
  hasActivePlan: boolean;
}

export interface CareTask {
  _id: Id;
  title: string;
  category: TaskCategory;
  frequency: TaskFrequency;
  instructions?: string;
  required: boolean;
}

export interface CarePlan {
  _id: Id;
  name: string;
  description?: string;
  patient: Ref;
  status: CarePlanStatus;
  startDate: IsoDate;
  endDate: IsoDate | null;
  doctorInstructions?: string;
  tasks: CareTask[];
  createdBy: Ref;
  updatedAt: IsoDate;
}

export interface Visit {
  _id: Id;
  /** Family view only: approved care update for this visit, if any. */
  careUpdateId?: Id | null;
  patient: Ref;
  caretaker: Ref & { role: UserRole };
  start: IsoDate;
  end: IsoDate;
  status: VisitStatus;
  checkInAt?: IsoDate | null;
  checkOutAt?: IsoDate | null;
  delayed?: boolean;
  notes?: string;
}

export interface VitalsRecord {
  temperatureF?: number | null;
  pulse?: number | null;
  systolic?: number | null;
  diastolic?: number | null;
  spo2?: number | null;
  bloodSugar?: number | null;
  weightKg?: number | null;
}

export interface CareUpdate {
  _id: Id;
  /** visit = the final visit report; task = one task sent while the visit runs (exactly one done task, no vitals). */
  kind: CareUpdateKind;
  patient: Ref;
  visit: { _id: Id; start: IsoDate; end: IsoDate };
  submittedBy: Ref & { role: UserRole };
  status: CareUpdateStatus;
  version: number;
  submittedAt: IsoDate;
  checkInAt?: IsoDate | null;
  checkOutAt?: IsoDate | null;
  /** Task updates: when the task was done (from the phone). */
  completedAt?: IsoDate | null;
  withinRadius?: boolean;
  tasks: Array<{ title: string; category: TaskCategory; done: boolean; note?: string }>;
  vitals: VitalsRecord;
  notes: string;
  /** thumbnailUrl: a small JPEG (≤ 320 px) for lists, on photos uploaded since thumbnails were added. */
  photos: Array<{ _id: Id; url: string; thumbnailUrl?: string; caption?: string }>;
  concern?: { severity: Severity; description: string } | null;
  review?: { reviewer: Ref; at: IsoDate; reason?: string; category?: RejectionCategory } | null;
  unreviewed?: boolean;
}

/** Admin view of one update: plus the patient's latest other approved updates, for comparison (up to 3). */
export interface CareUpdateDetail extends CareUpdate {
  previous: CareUpdate[];
  /** Visit reports: the tasks of the same visit already sent on their own, with their status. */
  sentTasks?: Array<{ _id: Id; title: string; status: CareUpdateStatus; submittedAt: IsoDate; withdrawn: boolean }>;
}

export interface CareUpdateHistoryEntry {
  action: 'submitted' | 'resubmitted' | 'approved' | 'rejected';
  actor: string;
  role: UserRole;
  timestamp: IsoDate;
  version: number;
  reason?: string;
}

export interface AlertEvent {
  action: 'reported' | 'assigned' | 'status_changed' | 'note';
  actor: string;
  timestamp: IsoDate;
  status?: AlertStatus;
  note?: string;
}

export interface Alert {
  _id: Id;
  patient: Ref & { age?: number; gender?: Gender; carePlan?: string | null; caretaker?: string | null };
  severity: Severity;
  title: string;
  description: string;
  reportedBy: Ref & { role: UserRole };
  assignedTo: Ref | null;
  status: AlertStatus;
  createdAt: IsoDate;
  resolutionNotes?: string | null;
  timeline?: AlertEvent[];
}

export interface Prescription {
  _id: Id;
  patient: Ref;
  doctor: Ref & { specialization?: string; registrationNumber?: string };
  uploadedBy: Ref & { role: UserRole };
  status: PrescriptionStatus;
  uploadedAt: IsoDate;
  prescribedOn: IsoDate;
  fileName: string;
  fileUrl: string;
  fileType?: string;
  fileSize?: number;
  diagnosis?: string;
  medicines: Array<{ name: string; dosage: string; frequency: string; duration: string; instructions?: string }>;
  /** The doctor's free-text medication details (the care app's form), when given. Families see it on approved prescriptions only. */
  medicationDetails?: string;
  notes?: string;
  review?: { reviewer: Ref; at: IsoDate; reason?: string } | null;
}

export interface StaffMember {
  _id: Id;
  name: string;
  role: StaffRole;
  mobile: string;
  email?: string;
  accountStatus: AccountStatus;
  assignedPatients: number;
  rating?: number;
  joinedAt: IsoDate;
  specialization?: string;
  registrationNumber?: string;
  onLeaveUntil?: IsoDate | null;
  address?: string;
  qualification?: string;
  govIdType?: GovIdType;
  govIdLastFour?: string;
  rejectionReason?: string | null;
}

/**
 * One document of an account under review. Never carries a link: the admin opens it through
 * `…/documents/:kind`, which signs a short-lived URL and records the access in the audit trail.
 */
export interface AccountDocument {
  kind: AccountDocumentKind;
  /** Approval is refused while a required document is missing (self-registered applicants). */
  required: boolean;
  /** null = not uploaded. */
  file: { fileName: string; fileType: string; fileSize: number; uploadedAt: IsoDate } | null;
}

export interface StaffDetail extends StaffMember {
  /** Doctors: clinic or hospital, when given at registration. */
  clinic?: string;
  /** Caretakers: experience, when given at registration. */
  experience?: string;
  /** Registered through the care app (needs approval); false = added by an admin. */
  selfRegistered: boolean;
  /** Government ID (`id_document`). */
  documents: AccountDocument[];
  patients: Array<Ref & { patientCode: string; nextVisitAt: IsoDate | null }>;
  stats: { visitsThisMonth: number; onTimeRate: number; approvalRate: number; avgReviewHours: number };
  recentVisits: Visit[];
}

/** GET /caretakers/:id/login-location (admin only): the caretaker's locked sign-in place and recent checks. */
export interface CaretakerLoginLocation {
  /** The locked place; null = not locked yet (they lock it at their next sign-in). */
  place: { lat: number; lng: number; accuracy: number | null; lockedAt: IsoDate } | null;
  /** "Allow from anywhere today": active until this instant (midnight in India), else null. */
  allowedUntil: IsoDate | null;
  /** Current patients: their home coordinates and the distance from the locked place (null = no place or no home coordinates). */
  patients: Array<Ref & { lat: number | null; lng: number | null; distanceMeters: number | null }>;
  /** The place is more than 200 m from every current patient's home that has coordinates (maybe locked at the wrong place). */
  farFromAllPatients: boolean;
  /** The latest 30 checks, newest first. */
  checks: LoginLocationCheck[];
}

export interface LoginLocationCheck {
  _id: Id;
  at: IsoDate;
  kind: LoginCheckKind;
  result: LoginCheckResult;
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  /** Metres from the locked place; null when there was no place or no reading. */
  distanceMeters: number | null;
}

export interface FamilyMember {
  _id: Id;
  name: string;
  mobile: string;
  email?: string;
  relationship: Relationship;
  patient: Ref;
  accountStatus: AccountStatus;
  registeredAt: IsoDate;
  approvedAt?: IsoDate | null;
  govIdType?: GovIdType;
  govIdLastFour?: string;
  proofFileName?: string;
  rejectionReason?: string | null;
}

/** GET /family-members/:id: what the admin needs to review an access request. */
export interface FamilyMemberDetail extends FamilyMember {
  address?: string;
  /** Registered through a family app (needs approval); false = added by an admin. */
  selfRegistered: boolean;
  /** Government ID (`id_document`) and proof of relationship (`relationship_proof`). */
  documents: AccountDocument[];
}

export interface Activity {
  id: Id;
  type: ActivityType;
  actor: { name: string; role: UserRole };
  patient: { name: string } | null;
  timestamp: IsoDate;
  description: string;
}

export interface Notification {
  _id: Id;
  type: NotificationType;
  /** Derived from type with NOTIFICATION_CATEGORY. */
  category?: NotificationCategory;
  title: string;
  body: string;
  link?: string;
  read: boolean;
  createdAt: IsoDate;
}

export interface ConversationParticipant extends Ref {
  role: UserRole;
}

export interface Conversation {
  _id: Id;
  participants: ConversationParticipant[];
  title: string;
  patient?: Ref | null;
  lastMessage: { body: string; at: IsoDate; senderId: Id } | null;
  unreadCount: number;
}

export interface Message {
  _id: Id;
  conversationId: Id;
  body: string;
  sender: ConversationParticipant;
  timestamp: IsoDate;
  attachments: Array<{ _id: Id; name: string; url: string; type: string }>;
  readBy: Id[];
  pending?: boolean;
}

export interface AdminUser {
  _id: Id;
  fullName: string;
  role: 'super_admin' | 'admin';
  mobile: string;
  email: string;
  accountStatus: AccountStatus;
  lastActiveAt: IsoDate | null;
}

export interface AuditLog {
  _id: Id;
  actor: { name: string; role: UserRole };
  action: string;
  entity: string;
  entityLabel: string;
  ip: string;
  createdAt: IsoDate;
}

export interface SystemSettings {
  checkInRadiusMeters: number;
  approvalSlaHours: number;
  sessionTimeoutMinutes: number;
  visitReminderMinutes: number;
  missedVisitGraceMinutes: number;
  smsEnabled: boolean;
  whatsappEnabled: boolean;
  emailEnabled: boolean;
  /** Caretakers sign in only near their locked place (ADR 0016). Off = they sign in as before. */
  loginLocationEnabled: boolean;
  /** How far (metres) from the locked place a caretaker may sign in: 50–500, default 100. */
  loginRadiusMeters: number;
}

export interface NotificationPreferences {
  newSubmissions: boolean;
  criticalAlerts: boolean;
  missedVisits: boolean;
  registrations: boolean;
  prescriptions: boolean;
  messages: boolean;
  dailyDigestEmail: boolean;
}

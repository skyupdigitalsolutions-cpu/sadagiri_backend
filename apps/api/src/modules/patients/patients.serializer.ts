import type {
  AccountStatus,
  AssignedPatient,
  CareTask,
  CareTeam,
  PatientDetail,
  PatientListItem,
  PatientOption,
  StaffPatientProfile,
  StaffPatientSummary,
  StaffRole,
  UserRole,
  VitalsRecord,
} from '@fc/contracts';
import type { BloodGroup, FamilyLinkStatus } from '../../generated/prisma/enums';
import { ageOn, istInstant } from '../../common/utils/ist';
import { signedUrlOrNull, type StoredFileRef } from '../../infra/storage/storage';
import type { PatientDetailRow, PatientListRow } from './patients.repository';

const BLOOD_GROUP: Record<BloodGroup, string> = { A_POS: 'A+', A_NEG: 'A-', B_POS: 'B+', B_NEG: 'B-', AB_POS: 'AB+', AB_NEG: 'AB-', O_POS: 'O+', O_NEG: 'O-' };
export const bloodGroupLabel = (g: BloodGroup | null) => (g ? BLOOD_GROUP[g] : undefined);

type Assignment = PatientListRow['assignments'][number];
const isDoctor = (a: { staff: { role: UserRole } }) => a.staff.role === 'doctor';

/** "Assigned caretaker" column: the longest-assigned caretaker or nurse (doctors are listed in the care team). */
function primaryCarer(assignments: readonly Assignment[]): PatientListItem['assignedCaretaker'] {
  const a = assignments.find((x) => !isDoctor(x));
  return a ? { _id: a.staff.id, name: a.staff.name, role: a.staff.role } : null;
}

export function toPatientListItem(row: PatientListRow): PatientListItem {
  const plan = row.carePlans[0];
  return {
    _id: row.id,
    patientCode: row.patientCode,
    name: row.name,
    dateOfBirth: row.dateOfBirth.toISOString(),
    gender: row.gender,
    contactNumber: row.contactNumber ?? '',
    address: { street: row.addressStreet ?? '', city: row.addressCity ?? '', state: row.addressState ?? '', pinCode: row.addressPincode ?? '' },
    emergencyContact: { name: row.emergencyContactName ?? '', number: row.emergencyContactMobile ?? '' },
    assignedCaretaker: primaryCarer(row.assignments),
    activeCarePlan: plan ? { _id: plan.id, name: plan.name } : null,
    familyLinked: row.familyLinks.length > 0,
    status: row.status,
    hasOpenAlert: row.alerts.length > 0,
    createdAt: row.createdAt.toISOString(),
  };
}

/** A family link as the admin sees it: a pending request shows as pending_approval, otherwise the account's status. */
function linkStatus(link: { status: FamilyLinkStatus; familyUser: { accountStatus: AccountStatus } }): AccountStatus {
  return link.status === 'pending' ? 'pending_approval' : link.familyUser.accountStatus;
}

export interface VisitStats {
  visitCount: number;
  lastVisitAt: Date | null;
  nextVisitAt: Date | null;
}

export function toPatientDetail(row: PatientDetailRow, stats: VisitStats): PatientDetail {
  const base = toPatientListItem({ ...row, familyLinks: row.familyLinks.filter((l) => l.status === 'active').map(() => ({ id: '' })) });
  const blood = bloodGroupLabel(row.bloodGroup);
  return {
    ...base,
    ...(row.medicalConditions ? { medicalConditions: row.medicalConditions } : {}),
    ...(row.allergies ? { allergies: row.allergies } : {}),
    ...(blood ? { bloodGroup: blood } : {}),
    careTeam: row.assignments.map((a) => ({ _id: a.staff.id, name: a.staff.name, role: a.staff.role, onLeaveUntil: a.staff.onLeaveUntil?.toISOString() ?? null })),
    family: row.familyLinks.map((l) => ({ _id: l.familyUser.id, name: l.familyUser.name, relationship: l.relationship, mobile: l.familyUser.mobile, status: linkStatus(l) })),
    visitCount: stats.visitCount,
    lastVisitAt: stats.lastVisitAt?.toISOString() ?? null,
    nextVisitAt: stats.nextVisitAt?.toISOString() ?? null,
    version: row.version,
  };
}

/** First of the upcoming visits that has not started yet. */
export function nextStart(visits: ReadonlyArray<{ date: Date; startTime: Date }>, now = Date.now()): Date | null {
  for (const v of visits) {
    const start = istInstant(v.date, v.startTime);
    if (start.getTime() > now) return start;
  }
  return null;
}

export function toPatientOption(row: {
  id: string;
  name: string;
  patientCode: string;
  assignments: Array<{ staff: { id: string; name: string; role: UserRole } }>;
  familyLinks: Array<{ familyUser: { name: string } }>;
  carePlans: Array<{ id: string }>;
}): PatientOption {
  return {
    _id: row.id,
    name: row.name,
    patientCode: row.patientCode,
    family: row.familyLinks[0]?.familyUser.name ?? null,
    caretakers: row.assignments.filter((a) => !isDoctor(a)).map((a) => ({ _id: a.staff.id, name: a.staff.name, role: a.staff.role })),
    hasActivePlan: row.carePlans.length > 0,
  };
}

const areaOf = (p: { addressArea: string | null; addressCity: string | null }) => p.addressArea ?? p.addressCity ?? '';

export function toAssignedPatient(row: {
  id: string;
  name: string;
  patientCode: string;
  dateOfBirth: Date;
  gender: AssignedPatient['gender'];
  addressArea: string | null;
  addressCity: string | null;
  medicalConditions: string | null;
  carePlans: Array<{ id: string }>;
  alerts: Array<{ id: string }>;
  visits: Array<{ date: Date; startTime: Date }>;
}): AssignedPatient {
  return {
    _id: row.id,
    name: row.name,
    patientCode: row.patientCode,
    age: ageOn(row.dateOfBirth),
    gender: row.gender,
    area: areaOf(row),
    conditionSummary: row.medicalConditions ?? '',
    hasActivePlan: row.carePlans.length > 0,
    nextVisitAt: nextStart(row.visits)?.toISOString() ?? null,
    hasOpenAlert: row.alerts.length > 0,
  };
}

interface StaffPatientRow {
  id: string;
  name: string;
  patientCode: string;
  dateOfBirth: Date;
  gender: AssignedPatient['gender'];
  addressStreet: string | null;
  addressArea: string | null;
  addressCity: string | null;
  addressState: string | null;
  addressPincode: string | null;
  addressLandmark: string | null;
  latitude: { toNumber(): number } | null;
  longitude: { toNumber(): number } | null;
  medicalConditions: string | null;
  allergies: string | null;
  bloodGroup: BloodGroup | null;
  emergencyContactName: string | null;
  emergencyContactMobile: string | null;
  emergencyContactRelation: string | null;
  assignments: Array<{ staff: { id: string; name: string; role: UserRole; mobile: string } }>;
  carePlans: Array<{
    id: string;
    name: string;
    startDate: Date;
    endDate: Date | null;
    doctorInstructions: string | null;
    tasks: Array<{ id: string; title: string; category: CareTask['category']; frequency: CareTask['frequency']; instructions: string | null; required: boolean }>;
  }>;
}

export interface RecentVisitRow {
  id: string;
  date: Date;
  startTime: Date;
  status: StaffPatientProfile['recentVisits'][number]['status'];
  checkInAt: Date | null;
  caretaker: { id: string; name: string; role: UserRole };
  careUpdates: Array<{ notes: string }>;
}

const SUMMARY_MAX = 160;
const summarise = (s: string) => (s.length > SUMMARY_MAX ? `${s.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : s);

/** GET /patients/:id for an assigned caretaker, nurse or doctor. */
/** Columns for StaffPatientSummary ("know before you go"). */
export const staffPatientSummarySelect = {
  id: true,
  name: true,
  patientCode: true,
  dateOfBirth: true,
  gender: true,
  addressStreet: true,
  addressArea: true,
  addressCity: true,
  addressState: true,
  addressPincode: true,
  addressLandmark: true,
  latitude: true,
  longitude: true,
  medicalConditions: true,
  allergies: true,
} as const;
export type StaffPatientSummaryRow = Pick<
  StaffPatientRow,
  | 'id' | 'name' | 'patientCode' | 'dateOfBirth' | 'gender' | 'addressStreet' | 'addressArea' | 'addressCity' | 'addressState'
  | 'addressPincode' | 'addressLandmark' | 'latitude' | 'longitude' | 'medicalConditions' | 'allergies'
>;

export function toStaffPatientSummary(row: StaffPatientSummaryRow): StaffPatientSummary {
  const address = [row.addressStreet, row.addressLandmark, row.addressArea, row.addressCity, row.addressState, row.addressPincode].filter(Boolean).join(', ');
  return {
    _id: row.id,
    name: row.name,
    patientCode: row.patientCode,
    age: ageOn(row.dateOfBirth),
    gender: row.gender,
    address,
    area: areaOf(row),
    location: row.latitude && row.longitude ? { lat: row.latitude.toNumber(), lng: row.longitude.toNumber() } : null,
    alerts: row.allergies ? `Allergies: ${row.allergies}` : '',
    conditionSummary: row.medicalConditions ?? '',
  };
}

export function toStaffPatientProfile(row: StaffPatientRow, recent: readonly RecentVisitRow[]): StaffPatientProfile {
  const plan = row.carePlans[0];
  const blood = bloodGroupLabel(row.bloodGroup);
  return {
    patient: {
      ...toStaffPatientSummary(row),
      ...(blood ? { bloodGroup: blood } : {}),
      emergencyContact: { name: row.emergencyContactName ?? '', phone: row.emergencyContactMobile ?? '', relationship: row.emergencyContactRelation ?? '' },
    },
    carePlan: plan
      ? {
          _id: plan.id,
          name: plan.name,
          startDate: plan.startDate.toISOString(),
          endDate: plan.endDate?.toISOString() ?? null,
          ...(plan.doctorInstructions ? { doctorInstructions: plan.doctorInstructions } : {}),
          tasks: plan.tasks.map((t) => ({
            _id: t.id,
            title: t.title,
            category: t.category,
            frequency: t.frequency,
            ...(t.instructions ? { instructions: t.instructions } : {}),
            required: t.required,
          })),
        }
      : null,
    careTeam: row.assignments.map((a) => ({ _id: a.staff.id, name: a.staff.name, role: a.staff.role, mobile: a.staff.mobile })),
    recentVisits: recent.map((v) => {
      const notes = v.careUpdates[0]?.notes;
      return {
        _id: v.id,
        at: (v.checkInAt ?? istInstant(v.date, v.startTime)).toISOString(),
        by: { _id: v.caretaker.id, name: v.caretaker.name, role: v.caretaker.role },
        status: v.status,
        ...(notes ? { summary: summarise(notes) } : {}),
      };
    }),
  };
}

export function toVitals(row: {
  visitDate: Date;
  temperatureF: { toNumber(): number } | null;
  pulse: number | null;
  bpSystolic: number | null;
  bpDiastolic: number | null;
  spo2: number | null;
  bloodSugar: number | null;
  weightKg: { toNumber(): number } | null;
}): VitalsRecord & { date: string } {
  return {
    date: row.visitDate.toISOString(),
    temperatureF: row.temperatureF?.toNumber() ?? null,
    pulse: row.pulse,
    systolic: row.bpSystolic,
    diastolic: row.bpDiastolic,
    spo2: row.spo2,
    bloodSugar: row.bloodSugar,
    weightKg: row.weightKg?.toNumber() ?? null,
  };
}

/** Shown to families as the number to call (contacts.helpline in the app settings). */
const HELPLINE = { name: 'Sadagiri Care Helpline', available: '9:00 AM – 6:00 PM IST, Mon–Sat' };

export async function toCareTeam(
  assignments: ReadonlyArray<{
    assignedAt: Date;
    staff: { id: string; name: string; role: UserRole; specialisation: string | null; registrationNumber: string | null; onLeaveUntil: Date | null; accountStatus: AccountStatus; photoUpload: StoredFileRef | null };
  }>,
  helpline: string,
  today: Date,
): Promise<CareTeam> {
  // Deactivated staff are no longer part of the team the family can contact.
  const active = assignments.filter((a) => a.staff.accountStatus === 'active' || a.staff.accountStatus === 'locked');
  const team: CareTeam = { caretakers: [], doctors: [], primaryContact: helpline ? { ...HELPLINE, phone: helpline } : null };
  for (const a of active) {
    const photoUrl = await signedUrlOrNull(a.staff.photoUpload);
    if (a.staff.role === 'doctor') {
      team.doctors.push({ _id: a.staff.id, name: a.staff.name, specialization: a.staff.specialisation ?? '', registrationNumber: a.staff.registrationNumber ?? '', photoUrl, canMessage: true });
    } else {
      const onLeave = !!a.staff.onLeaveUntil && a.staff.onLeaveUntil >= today;
      team.caretakers.push({
        _id: a.staff.id,
        name: a.staff.name,
        designation: a.staff.role as Exclude<StaffRole, 'doctor'>,
        photoUrl,
        status: onLeave ? 'on_leave' : 'active',
        assignedSince: a.assignedAt.toISOString(),
        canMessage: true,
      });
    }
  }
  return team;
}

import type { Db, Tx } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import { storedFileSelect } from '../../infra/storage/storage';
import { visitSelect } from '../visits/visit.serializer';
import type { Sort } from '../../common/schemas';

type Client = Db | Tx;

/** Alerts that still need someone (PatientListItem.hasOpenAlert: high or critical only). */
export const OPEN_ALERT = { status: { in: ['open', 'assigned', 'in_progress'] as Array<'open' | 'assigned' | 'in_progress'> }, severity: { in: ['critical', 'high'] as Array<'critical' | 'high'> } };

/** Scope: a staff member sees a patient only while currently assigned (checked in the query, every time). */
export const assignedTo = (staffId: string): Prisma.PatientWhereInput => ({ assignments: { some: { staffId, unassignedAt: null } } });
/** Scope: a family member sees only the patient of their active link. */
export const linkedTo = (familyUserId: string): Prisma.PatientWhereInput => ({ familyLinks: { some: { familyUserId, status: 'active' } } });

const currentAssignments = {
  where: { unassignedAt: null },
  orderBy: { assignedAt: 'asc' },
  select: { role: true, assignedAt: true, staff: { select: { id: true, name: true, role: true, mobile: true, onLeaveUntil: true } } },
} as const;

export const listSelect = {
  id: true,
  patientCode: true,
  name: true,
  dateOfBirth: true,
  gender: true,
  contactNumber: true,
  addressStreet: true,
  addressCity: true,
  addressState: true,
  addressPincode: true,
  emergencyContactName: true,
  emergencyContactMobile: true,
  status: true,
  createdAt: true,
  assignments: currentAssignments,
  carePlans: { where: { status: 'active' }, orderBy: { startDate: 'desc' }, take: 1, select: { id: true, name: true } },
  familyLinks: { where: { status: 'active' }, take: 1, select: { id: true } },
  alerts: { where: OPEN_ALERT, take: 1, select: { id: true } },
} as const satisfies Prisma.PatientSelect;

export const detailSelect = {
  ...listSelect,
  medicalConditions: true,
  allergies: true,
  bloodGroup: true,
  version: true,
  familyLinks: {
    where: { status: { in: ['pending', 'active'] } },
    orderBy: { createdAt: 'desc' },
    select: { status: true, relationship: true, familyUser: { select: { id: true, name: true, mobile: true, accountStatus: true } } },
  },
} as const satisfies Prisma.PatientSelect;

export type PatientListRow = Prisma.PatientGetPayload<{ select: typeof listSelect }>;
export type PatientDetailRow = Prisma.PatientGetPayload<{ select: typeof detailSelect }>;

export type PatientSortField = 'name' | 'age' | 'status' | 'createdAt' | 'code';

function listWhere(f: { search: string; status?: 'active' | 'inactive' | 'discharged'; hasCarePlan?: 'with' | 'without'; hasFamily?: 'linked' | 'not_linked' }): Prisma.PatientWhereInput {
  const and: Prisma.PatientWhereInput[] = [];
  if (f.search) {
    const digits = f.search.replace(/\D/g, '');
    and.push({
      OR: [
        { name: { contains: f.search, mode: 'insensitive' } },
        { patientCode: { contains: f.search, mode: 'insensitive' } },
        ...(digits.length >= 4 ? [{ contactNumber: { contains: digits } }] : []),
      ],
    });
  }
  if (f.status) and.push({ status: f.status });
  if (f.hasCarePlan) and.push({ carePlans: f.hasCarePlan === 'with' ? { some: { status: 'active' } } : { none: { status: 'active' } } });
  if (f.hasFamily) and.push({ familyLinks: f.hasFamily === 'linked' ? { some: { status: 'active' } } : { none: { status: 'active' } } });
  return and.length ? { AND: and } : {};
}

function listOrder(sort: Sort<PatientSortField>): Prisma.PatientOrderByWithRelationInput[] {
  switch (sort.field) {
    // Older first = earlier date of birth.
    case 'age':
      return [{ dateOfBirth: sort.dir === 'asc' ? 'desc' : 'asc' }, { name: 'asc' }];
    case 'status':
      return [{ status: sort.dir }, { name: 'asc' }];
    case 'createdAt':
      return [{ createdAt: sort.dir }];
    case 'code':
      return [{ patientCode: sort.dir }];
    default:
      return [{ name: sort.dir }, { patientCode: 'asc' }];
  }
}

export const patientsRepository = {
  async list(db: Client, f: Parameters<typeof listWhere>[0], sort: Sort<PatientSortField>, page: number, limit: number) {
    const where = listWhere(f);
    const [rows, total] = await Promise.all([
      db.patient.findMany({ where, orderBy: listOrder(sort), skip: (page - 1) * limit, take: limit, select: listSelect }),
      db.patient.count({ where }),
    ]);
    return { rows, total };
  },

  findDetail(db: Client, id: string) {
    return db.patient.findUnique({ where: { id }, select: detailSelect });
  },

  /** Visit counters for PatientDetail. */
  async visitStats(db: Client, patientId: string, today: Date) {
    const [visitCount, last, upcoming] = await Promise.all([
      db.visit.count({ where: { patientId, status: 'completed' } }),
      db.visit.findFirst({ where: { patientId, status: 'completed' }, orderBy: [{ date: 'desc' }, { endTime: 'desc' }], select: { date: true, endTime: true, checkOutAt: true } }),
      db.visit.findMany({ where: { patientId, status: 'scheduled', date: { gte: today } }, orderBy: [{ date: 'asc' }, { startTime: 'asc' }], take: 5, select: { date: true, startTime: true } }),
    ]);
    return { visitCount, last, upcoming };
  },

  create(tx: Tx, data: Prisma.PatientUncheckedCreateInput) {
    return tx.patient.create({ data, select: { id: true } });
  },

  /** Compare-and-set on `version`: 0 rows = someone saved in between. */
  async updateIfVersion(tx: Tx, id: string, version: number, data: Prisma.PatientUncheckedUpdateManyInput): Promise<boolean> {
    const { count } = await tx.patient.updateMany({ where: { id, version }, data: { ...data, version: { increment: 1 } } });
    return count === 1;
  },

  findSameNameAndDob(db: Client, name: string, dob: Date, excludeId?: string) {
    return db.patient.findFirst({
      where: { name: { equals: name, mode: 'insensitive' }, dateOfBirth: dob, ...(excludeId ? { NOT: { id: excludeId } } : {}) },
      select: { id: true, name: true, dateOfBirth: true },
    });
  },

  async contactNumberUsed(db: Client, number: string, excludeId?: string): Promise<boolean> {
    return (await db.patient.count({ where: { contactNumber: number, ...(excludeId ? { NOT: { id: excludeId } } : {}) } })) > 0;
  },

  lookup(db: Client, search: string) {
    return db.patient.findMany({
      where: {
        status: 'active',
        ...(search ? { OR: [{ name: { contains: search, mode: 'insensitive' } }, { patientCode: { contains: search, mode: 'insensitive' } }] } : {}),
      },
      orderBy: { name: 'asc' },
      take: 20,
      select: {
        id: true,
        name: true,
        patientCode: true,
        assignments: { where: { unassignedAt: null }, orderBy: { assignedAt: 'asc' }, select: { staff: { select: { id: true, name: true, role: true } } } },
        familyLinks: { where: { status: { in: ['pending', 'active'] } }, take: 1, select: { familyUser: { select: { name: true } } } },
        carePlans: { where: { status: 'active' }, take: 1, select: { id: true } },
      },
    });
  },

  /** Staff: their current patients (scope in the query). */
  assignedTo(db: Client, staffId: string, q: string, today: Date) {
    return db.patient.findMany({
      where: {
        ...assignedTo(staffId),
        ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { patientCode: { contains: q, mode: 'insensitive' } }] } : {}),
      },
      orderBy: { name: 'asc' },
      take: 200,
      select: {
        id: true,
        name: true,
        patientCode: true,
        dateOfBirth: true,
        gender: true,
        addressArea: true,
        addressCity: true,
        medicalConditions: true,
        carePlans: { where: { status: 'active' }, take: 1, select: { id: true } },
        alerts: { where: OPEN_ALERT, take: 1, select: { id: true } },
        visits: {
          where: { caretakerId: staffId, status: 'scheduled', date: { gte: today } },
          orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
          take: 3,
          select: { date: true, startTime: true },
        },
      },
    });
  },

  /** Staff profile of one patient; null when not assigned to this staff member (→ 404). */
  findForStaff(db: Client, id: string, staffId: string) {
    return db.patient.findFirst({
      where: { id, ...assignedTo(staffId) },
      select: {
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
        bloodGroup: true,
        emergencyContactName: true,
        emergencyContactMobile: true,
        emergencyContactRelation: true,
        assignments: currentAssignments,
        carePlans: {
          where: { status: 'active' },
          orderBy: { startDate: 'desc' },
          take: 1,
          select: {
            id: true,
            name: true,
            startDate: true,
            endDate: true,
            doctorInstructions: true,
            tasks: { orderBy: { sortOrder: 'asc' }, select: { id: true, title: true, category: true, frequency: true, instructions: true, required: true } },
          },
        },
      },
    });
  },

  recentVisits(db: Client, patientId: string, today: Date) {
    return db.visit.findMany({
      where: { patientId, date: { lte: today }, status: { in: ['completed', 'missed', 'in_progress'] } },
      orderBy: [{ date: 'desc' }, { startTime: 'desc' }],
      take: 5,
      select: {
        id: true,
        date: true,
        startTime: true,
        status: true,
        checkInAt: true,
        caretaker: { select: { id: true, name: true, role: true } },
        careUpdates: { where: { status: 'approved', kind: 'visit' }, take: 1, select: { notes: true } },
      },
    });
  },

  exists(db: Client, id: string) {
    return db.patient.findUnique({ where: { id }, select: { id: true } });
  },

  /** Approved visit reports only (vitals shown to admins come from reviewed data; a task update has no vitals). */
  vitals(db: Client, patientId: string, from: Date) {
    return db.careUpdate.findMany({
      where: { patientId, status: 'approved', kind: 'visit', visitDate: { gte: from } },
      orderBy: [{ visitDate: 'asc' }, { submittedAt: 'asc' }],
      select: { visitDate: true, temperatureF: true, pulse: true, bpSystolic: true, bpDiastolic: true, spo2: true, bloodSugar: true, weightKg: true },
    });
  },

  visits(db: Client, patientId: string, scope: 'upcoming' | 'past', today: Date, take: number) {
    return db.visit.findMany({
      where:
        scope === 'upcoming'
          ? { patientId, date: { gte: today }, status: { in: ['scheduled', 'in_progress'] } }
          : { patientId, date: { lte: today }, status: { in: ['completed', 'missed', 'cancelled', 'in_progress', 'scheduled'] } },
      orderBy: scope === 'upcoming' ? [{ date: 'asc' }, { startTime: 'asc' }] : [{ date: 'desc' }, { startTime: 'desc' }],
      take,
      select: visitSelect,
    });
  },

  /** Family: the care team of their linked patient; null outside their scope. */
  careTeamForFamily(db: Client, patientId: string, familyUserId: string) {
    return db.patient.findFirst({
      where: { id: patientId, ...linkedTo(familyUserId) },
      select: {
        id: true,
        assignments: {
          where: { unassignedAt: null },
          orderBy: { assignedAt: 'asc' },
          select: {
            assignedAt: true,
            staff: { select: { id: true, name: true, role: true, specialisation: true, registrationNumber: true, onLeaveUntil: true, accountStatus: true, photoUpload: { select: storedFileSelect } } },
          },
        },
      },
    });
  },
};

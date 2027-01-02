import type { Db, Tx } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import type { VisitStatus } from '../../generated/prisma/enums';
import { staffPatientSummarySelect } from '../patients/patients.serializer';
import { staffVisitSelect, visitSelect } from './visit.serializer';

type Client = Db | Tx;

/** Visits that hold the staff member's time (the exclusion constraint covers the same statuses). */
export const LIVE: VisitStatus[] = ['scheduled', 'in_progress'];
const STAFF_ROLES = ['caretaker', 'nurse', 'doctor'] as const;

/** Visits a caller may see as family: their patient, through an active link. */
export const familyCanSee = (familyUserId: string): Prisma.PatientWhereInput => ({ familyLinks: { some: { familyUserId, status: 'active' } } });

/**
 * Scheduled visits whose start + grace has passed without a check-in. `cutoff` = the IST date and time of
 * (now − grace): started before it ⇔ delayed.
 */
export const delayedWhere = (cutoff: { date: Date; time: Date }): Prisma.VisitWhereInput => ({
  status: 'scheduled',
  checkInAt: null,
  OR: [{ date: { lt: cutoff.date } }, { date: cutoff.date, startTime: { lt: cutoff.time } }],
});

/** The visit's approved visit report (a task sent on its own does not make a visit look reported, ADR 0017). */
export const familyVisitSelect = { ...visitSelect, careUpdates: { where: { status: 'approved', kind: 'visit' }, take: 1, select: { id: true } } } as const;

/** Own visit with what check-in, check-out and the detail screen need. */
export const ownVisitSelect = {
  ...staffVisitSelect,
  version: true,
  checkInLatitude: true,
  checkInLongitude: true,
  checkInDistanceM: true,
  withinRadius: true,
  checkOutLatitude: true,
  checkOutLongitude: true,
  caretaker: { select: { id: true, name: true } },
  patient: { select: { ...staffPatientSummarySelect } },
} as const satisfies Prisma.VisitSelect;
export type OwnVisitRow = Prisma.VisitGetPayload<{ select: typeof ownVisitSelect }>;

export const visitsRepository = {
  /* ───────────── Reads per caller ───────────── */
  async adminList(db: Client, where: Prisma.VisitWhereInput, page: number, limit: number) {
    const [rows, total] = await Promise.all([
      db.visit.findMany({ where, orderBy: [{ date: 'asc' }, { startTime: 'asc' }, { id: 'asc' }], skip: (page - 1) * limit, take: limit, select: visitSelect }),
      db.visit.count({ where }),
    ]);
    return { rows, total };
  },

  async staffList(db: Client, where: Prisma.VisitWhereInput, dir: 'asc' | 'desc', page: number, limit: number) {
    const [rows, total] = await Promise.all([
      db.visit.findMany({ where, orderBy: [{ date: dir }, { startTime: dir }, { id: 'asc' }], skip: (page - 1) * limit, take: limit, select: staffVisitSelect }),
      db.visit.count({ where }),
    ]);
    return { rows, total };
  },

  async familyList(db: Client, where: Prisma.VisitWhereInput, dir: 'asc' | 'desc', page: number, limit: number) {
    const [rows, total] = await Promise.all([
      db.visit.findMany({ where, orderBy: [{ date: dir }, { startTime: dir }, { id: 'asc' }], skip: (page - 1) * limit, take: limit, select: familyVisitSelect }),
      db.visit.count({ where }),
    ]);
    return { rows, total };
  },

  linkedPatient(db: Client, patientId: string, familyUserId: string) {
    return db.patient.findFirst({ where: { id: patientId, ...familyCanSee(familyUserId) }, select: { id: true } });
  },

  monthOf(db: Client, patientId: string, from: Date, to: Date) {
    return db.visit.findMany({ where: { patientId, date: { gte: from, lt: to } }, orderBy: [{ date: 'asc' }, { startTime: 'asc' }], select: { date: true, status: true } });
  },

  findOwn(db: Client, id: string, staffId: string) {
    return db.visit.findFirst({ where: { id, caretakerId: staffId }, select: ownVisitSelect });
  },

  findForAdmin(db: Client, id: string) {
    return db.visit.findUnique({ where: { id }, select: { ...visitSelect, caretakerId: true, patientId: true } });
  },

  /* ───────────── Scheduling ───────────── */
  findPatient(db: Client, id: string) {
    return db.patient.findUnique({ where: { id }, select: { id: true, name: true, status: true } });
  },

  findStaff(db: Client, id: string) {
    return db.user.findFirst({
      where: { id, role: { in: [...STAFF_ROLES] } },
      select: { id: true, name: true, role: true, designation: true, accountStatus: true, onLeaveUntil: true },
    });
  },

  /** Live visits of the staff member on these dates that overlap [start, end). */
  clashes(db: Client, staffId: string, dates: readonly Date[], start: Date, end: Date) {
    return db.visit.findMany({
      where: { caretakerId: staffId, status: { in: LIVE }, date: { in: [...dates] }, startTime: { lt: end }, endTime: { gt: start } },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
      select: { id: true, date: true, startTime: true, endTime: true, patient: { select: { name: true } } },
    });
  },

  currentAssignment(db: Client, patientId: string, staffId: string) {
    return db.patientAssignment.findFirst({ where: { patientId, staffId, unassignedAt: null }, select: { id: true } });
  },

  /** Family members who follow the patient (active link): notified of schedule changes. */
  familyOf(db: Client, patientId: string) {
    return db.familyLink.findMany({ where: { patientId, status: 'active' }, select: { familyUserId: true } });
  },

  /* ───────────── Tasks for a visit ───────────── */
  /** Active plans covering that day, oldest first; tasks in their order. */
  activePlansOn(db: Client, patientIds: readonly string[], date: Date) {
    return db.carePlan.findMany({
      where: { patientId: { in: [...patientIds] }, status: 'active', startDate: { lte: date }, OR: [{ endDate: null }, { endDate: { gte: date } }] },
      orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        name: true,
        patientId: true,
        tasks: { orderBy: { sortOrder: 'asc' }, select: { id: true, title: true, category: true, frequency: true, instructions: true, required: true } },
      },
    });
  },

  /** The patient's visits that count for daily/weekly tasks (not cancelled or missed) in [from, to]. */
  patientVisitsBetween(db: Client, patientId: string, from: Date, to: Date) {
    return db.visit.findMany({
      where: { patientId, date: { gte: from, lte: to }, status: { notIn: ['cancelled', 'missed'] } },
      select: { id: true, date: true, startTime: true },
    });
  },

  assignedDoctor(db: Client, patientId: string) {
    return db.patientAssignment.findFirst({
      where: { patientId, unassignedAt: null, role: 'doctor', staff: { accountStatus: 'active' } },
      orderBy: { assignedAt: 'asc' },
      select: { staff: { select: { id: true, name: true, mobile: true, specialisation: true } } },
    });
  },

  /** Task updates of a visit (GET /visits/:id taskUpdates, ADR 0017). */
  taskUpdates(db: Client, visitId: string) {
    return db.careUpdate.findMany({
      where: { visitId, kind: 'task' },
      orderBy: { submittedAt: 'asc' },
      select: { id: true, planTaskId: true, status: true, version: true, rejectionReason: true, submittedAt: true, withdrawnAt: true, _count: { select: { photos: true } } },
    });
  },

  /* ───────────── Sweep ───────────── */
  activeAdmins(db: Client) {
    return db.user.findMany({ where: { role: { in: ['admin', 'super_admin'] }, accountStatus: 'active' }, select: { id: true, notificationPreferences: true } });
  },
};

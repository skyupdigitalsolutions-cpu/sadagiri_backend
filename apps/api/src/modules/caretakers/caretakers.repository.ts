import type { Db, Tx } from '../../config/database';
import type { Sort } from '../../common/schemas';
import type { Prisma } from '../../generated/prisma/client';
import type { AccountStatus, Role } from '../../generated/prisma/enums';
import { visitSelect } from '../visits/visit.serializer';
import { NOT_REJECTED } from '../accounts/identity';

type Client = Db | Tx;
export const STAFF: Role[] = ['caretaker', 'nurse', 'doctor'];

export const staffMemberSelect = {
  id: true,
  name: true,
  role: true,
  mobile: true,
  email: true,
  accountStatus: true,
  createdAt: true,
  approvedAt: true,
  specialisation: true,
  registrationNumber: true,
  qualification: true,
  onLeaveUntil: true,
  addressStreet: true,
  governmentIdType: true,
  governmentIdLast4: true,
  rejectionReason: true,
  _count: { select: { assignments: { where: { unassignedAt: null } } } },
} as const satisfies Prisma.UserSelect;
export type StaffMemberRow = Prisma.UserGetPayload<{ select: typeof staffMemberSelect }>;

export type StaffSortField = 'name' | 'designation' | 'patients' | 'status' | 'registered';

function order(sort: Sort<StaffSortField>): Prisma.UserOrderByWithRelationInput[] {
  switch (sort.field) {
    case 'designation':
      return [{ role: sort.dir }, { name: 'asc' }];
    case 'patients':
      return [{ assignments: { _count: sort.dir } }, { name: 'asc' }];
    case 'status':
      return [{ accountStatus: sort.dir }, { name: 'asc' }];
    case 'registered':
      return [{ createdAt: sort.dir }];
    default:
      return [{ name: sort.dir }];
  }
}

export const caretakersRepository = {
  async list(db: Client, f: { search: string; status?: AccountStatus; designation?: Role }, sort: Sort<StaffSortField>, page: number, limit: number) {
    const digits = f.search.replace(/\D/g, '');
    const where: Prisma.UserWhereInput = {
      role: f.designation ? f.designation : { in: STAFF },
      ...(f.status ? { accountStatus: f.status } : {}),
      ...(f.search
        ? { OR: [{ name: { contains: f.search, mode: 'insensitive' } }, ...(digits.length >= 4 ? [{ mobile: { contains: digits } }] : [])] }
        : {}),
    };
    const [rows, total] = await Promise.all([
      db.user.findMany({ where, orderBy: order(sort), skip: (page - 1) * limit, take: limit, select: staffMemberSelect }),
      db.user.count({ where }),
    ]);
    return { rows, total };
  },

  findMember(db: Client, id: string) {
    return db.user.findFirst({ where: { id, role: { in: STAFF } }, select: staffMemberSelect });
  },

  /** Registration details shown on the profile only (doctor's clinic, caretaker's experience). */
  findProfileExtras(db: Client, id: string) {
    return db.user.findFirst({ where: { id, role: { in: STAFF } }, select: { clinic: true, experience: true } });
  },

  currentPatients(db: Client, staffId: string) {
    return db.patientAssignment.findMany({
      where: { staffId, unassignedAt: null },
      orderBy: { assignedAt: 'asc' },
      select: { patient: { select: { id: true, name: true, patientCode: true } } },
    });
  },

  upcomingVisits(db: Client, staffId: string, patientIds: string[], today: Date) {
    return db.visit.findMany({
      where: { caretakerId: staffId, patientId: { in: patientIds }, status: 'scheduled', date: { gte: today } },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
      take: 200,
      select: { patientId: true, date: true, startTime: true },
    });
  },

  completedVisitsBetween(db: Client, staffId: string, from: Date, to: Date) {
    return db.visit.findMany({
      where: { caretakerId: staffId, status: 'completed', date: { gte: from, lt: to } },
      select: { date: true, startTime: true, checkInAt: true },
    });
  },

  /** Reviewed care updates since `from` (approval rate, review time). */
  reviewedUpdatesSince(db: Client, staffId: string, from: Date) {
    return db.careUpdate.findMany({
      where: { caretakerId: staffId, status: { in: ['approved', 'rejected'] }, reviewedAt: { gte: from } },
      select: { status: true, submittedAt: true, reviewedAt: true },
    });
  },

  recentVisits(db: Client, staffId: string, today: Date) {
    return db.visit.findMany({
      where: { caretakerId: staffId, date: { lte: today } },
      orderBy: [{ date: 'desc' }, { startTime: 'desc' }],
      take: 8,
      select: visitSelect,
    });
  },

  async mobileTaken(db: Client, mobile: string): Promise<boolean> {
    return (await db.user.count({ where: { mobile, ...NOT_REJECTED } })) > 0;
  },

  lookup(db: Client, role?: Role) {
    return db.user.findMany({
      where: { role: role ?? { in: STAFF }, accountStatus: 'active' },
      orderBy: { name: 'asc' },
      take: 500,
      select: { id: true, name: true, role: true },
    });
  },
};

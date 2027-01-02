import type { Db, Tx } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import { careUpdateSelect } from './care-updates.serializer';

type Client = Db | Tx;

/** The caller's own visit, with what a submission needs. */
export const submitVisitSelect = {
  id: true,
  patientId: true,
  caretakerId: true,
  date: true,
  startTime: true,
  endTime: true,
  status: true,
  checkInAt: true,
  checkOutAt: true,
  withinRadius: true,
  patient: { select: { id: true, name: true } },
  caretaker: { select: { id: true, name: true } },
} as const satisfies Prisma.VisitSelect;
export type SubmitVisitRow = Prisma.VisitGetPayload<{ select: typeof submitVisitSelect }>;

/** What resubmit, approve and reject check inside their transaction (after SELECT … FOR UPDATE). */
export const lockedSelect = {
  id: true,
  status: true,
  version: true,
  kind: true,
  planTaskId: true,
  withdrawnAt: true,
  patientId: true,
  caretakerId: true,
  visitId: true,
  visitDate: true,
  reviewedAt: true,
  clientUpdatedAt: true,
  patient: { select: { id: true, name: true } },
  caretaker: { select: { id: true, name: true } },
  photos: { select: { uploadId: true } },
  tasks: { take: 1, orderBy: { sortOrder: 'asc' }, select: { title: true } },
  concerns: { orderBy: { reportedAt: 'desc' }, take: 1, select: { severity: true, description: true } },
} as const satisfies Prisma.CareUpdateSelect;
export type LockedRow = Prisma.CareUpdateGetPayload<{ select: typeof lockedSelect }>;

export const careUpdatesRepository = {
  find(db: Client, where: Prisma.CareUpdateWhereInput) {
    return db.careUpdate.findFirst({ where, select: careUpdateSelect });
  },

  async list(db: Client, where: Prisma.CareUpdateWhereInput, orderBy: Prisma.CareUpdateOrderByWithRelationInput[], page: number, limit: number) {
    const [rows, total] = await Promise.all([
      db.careUpdate.findMany({ where, orderBy, skip: (page - 1) * limit, take: limit, select: careUpdateSelect }),
      db.careUpdate.count({ where }),
    ]);
    return { rows, total };
  },

  countsBy(db: Client, where: Prisma.CareUpdateWhereInput) {
    return db.careUpdate.groupBy({ by: ['status'], where, _count: { _all: true } });
  },

  /**
   * Row lock for status commands: concurrent approve/reject/resubmit of one update are serialised, and the
   * state is read again after the lock (the current-state check).
   */
  async lock(tx: Tx, id: string): Promise<LockedRow | null> {
    await tx.$queryRaw`SELECT id FROM care_updates WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.careUpdate.findUnique({ where: { id }, select: lockedSelect });
  },

  /** Serialises submissions for one visit (the partial unique index is the backstop). */
  async lockVisit(tx: Tx, visitId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM visits WHERE id = ${visitId}::uuid FOR UPDATE`;
  },

  ownVisit(db: Client, visitId: string, staffId: string) {
    return db.visit.findFirst({ where: { id: visitId, caretakerId: staffId }, select: submitVisitSelect });
  },

  /** A visit report for the visit that is pending or approved (one live visit report per visit; task updates do not count). */
  liveForVisit(db: Client, visitId: string) {
    return db.careUpdate.findFirst({ where: { visitId, kind: 'visit', status: { not: 'rejected' } }, select: { id: true, status: true } });
  },

  /** The task update for one task of a visit (at most one, whatever its status: care_updates_one_per_task). */
  taskUpdateFor(db: Client, visitId: string, planTaskId: string) {
    return db.careUpdate.findFirst({ where: { visitId, kind: 'task', planTaskId }, select: { id: true, status: true, version: true } });
  },

  /** Task updates of a visit, for GET /visits/:id (taskUpdates) and the final report's done rule. */
  taskUpdatesOfVisit(db: Client, visitId: string) {
    return db.careUpdate.findMany({
      where: { visitId, kind: 'task' },
      orderBy: { submittedAt: 'asc' },
      select: { id: true, planTaskId: true, status: true, version: true, rejectionReason: true, submittedAt: true, withdrawnAt: true, _count: { select: { photos: true } } },
    });
  },

  /** Plan tasks of this patient among the submitted ids: their title and category are copied into the update. */
  planTasks(db: Client, patientId: string, ids: readonly string[]) {
    if (!ids.length) return Promise.resolve([]);
    return db.carePlanTask.findMany({ where: { id: { in: [...ids] }, carePlan: { patientId } }, select: { id: true, title: true, category: true } });
  },

  /** Active admins with their preferences (care_update_submitted goes to those with newSubmissions on). */
  activeAdmins(db: Client) {
    return db.user.findMany({ where: { role: { in: ['admin', 'super_admin'] }, accountStatus: 'active' }, select: { id: true, notificationPreferences: true } });
  },

  /** Family members of the patient with an active link and an active account. */
  family(db: Client, patientId: string) {
    return db.user.findMany({
      where: { role: 'family', accountStatus: 'active', familyLinks: { some: { patientId, status: 'active' } } },
      select: { id: true, notificationPreferences: true },
    });
  },

  /** Submissions (audit create / resubmit) for the history. */
  submissions(db: Client, id: string) {
    return db.auditLog.findMany({
      where: { resource: 'care_update', resourceId: id, action: { in: ['create', 'update'] } },
      orderBy: { createdAt: 'asc' },
      select: { action: true, changes: true, createdAt: true, performedBy: { select: { name: true, role: true } } },
    });
  },

  decisions(db: Client, id: string) {
    return db.approvalRecord.findMany({
      where: { subjectType: 'care_update', subjectId: id },
      orderBy: { decidedAt: 'asc' },
      select: { decision: true, reason: true, version: true, decidedAt: true, decidedBy: { select: { name: true, role: true } } },
    });
  },
};

import type { CareUpdate, CareUpdateDetail, CareUpdateHistoryEntry, Pagination, StaffCareUpdate } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { AuthContext } from '../../common/context';
import { notFound } from '../../common/errors';
import { pagination } from '../../common/http';
import { isUuid, sortOf } from '../../common/schemas';
import type { Prisma } from '../../generated/prisma/client';
import { familyCanSee, visitsRepository } from '../visits/visits.repository';
import { careUpdatesRepository as repo } from './care-updates.repository';
import type { CareUpdateListQuery, MineQuery, StoredStatus } from './care-updates.schemas';
import { careUpdateSelect, toAdminCareUpdate, toFamilyCareUpdate, toHistoryEntry, toStaffCareUpdate, type HistoryRow } from './care-updates.serializer';

export type StatusCounts = Record<'all' | StoredStatus, number>;

/** Up to this many other approved updates of the patient come with the admin detail (admin-web mock). */
const PREVIOUS = 3;
const SORT_FIELDS = ['submittedAt', 'createdAt', 'visitDate'] as const;

const utcDay = (d: string) => new Date(`${d}T00:00:00Z`);

/**
 * The approval gate for every family read: approved only, and only for a patient the caller follows through
 * an active family link. Combined with the caller's own filters by AND, so no filter can widen it.
 */
export const familyGate = (familyUserId: string): Prisma.CareUpdateWhereInput => ({ status: 'approved', patient: familyCanSee(familyUserId) });

function countsOf(groups: Array<{ status: StoredStatus; _count: { _all: number } }>): StatusCounts {
  const out: StatusCounts = { all: 0, pending_approval: 0, approved: 0, rejected: 0 };
  for (const g of groups) {
    out[g.status] = g._count._all;
    out.all += g._count._all;
  }
  return out;
}

export const careUpdatesService = {
  /**
   * GET /care-updates. Admin: any patient and status. Family: status is forced to approved whatever is sent,
   * and patientId must be their linked patient (404 otherwise, like the other family reads).
   */
  async list(auth: AuthContext, q: CareUpdateListQuery): Promise<{ items: CareUpdate[]; pagination: Pagination }> {
    const db = getDb();
    const family = auth.role === 'family';
    const and: Prisma.CareUpdateWhereInput[] = [];
    if (family) {
      and.push(familyGate(auth.userId));
      if (q.patientId) {
        if (!isUuid(q.patientId) || !(await visitsRepository.linkedPatient(db, q.patientId.toLowerCase(), auth.userId))) throw notFound();
        and.push({ patientId: q.patientId.toLowerCase() });
      }
    } else {
      if (q.status) and.push({ status: q.status });
      if (q.patientId) {
        if (!isUuid(q.patientId)) return { items: [], pagination: pagination(q.page, q.limit, 0) };
        and.push({ patientId: q.patientId.toLowerCase() });
      }
    }
    if (q.kind) and.push({ kind: q.kind });
    if (q.startDate) and.push({ visitDate: { gte: utcDay(q.startDate) } });
    if (q.endDate) and.push({ visitDate: { lte: utcDay(q.endDate) } });
    if (q.category.length) and.push({ tasks: { some: { done: true, category: { in: q.category } } } });

    const sort = sortOf(q.sort, SORT_FIELDS, { field: 'submittedAt', dir: 'desc' });
    const { rows, total } = await repo.list(db, { AND: and }, [{ [sort.field]: sort.dir }, { id: sort.dir }], q.page, q.limit);
    // Family: the serializer refuses anything not approved; filtering here keeps one bad row from failing the page.
    const items = family ? await Promise.all(rows.filter((r) => r.status === 'approved').map(toFamilyCareUpdate)) : await Promise.all(rows.map(toAdminCareUpdate));
    return { items, pagination: pagination(q.page, q.limit, total) };
  },

  /** GET /care-updates/:id, per caller: admin CareUpdateDetail, staff own StaffCareUpdate, family approved CareUpdate. */
  async detail(auth: AuthContext, id: string): Promise<CareUpdateDetail | StaffCareUpdate | CareUpdate> {
    const db = getDb();
    if (auth.role === 'family') {
      const row = await repo.find(db, { AND: [{ id }, familyGate(auth.userId)] });
      if (!row || row.status !== 'approved') throw notFound();
      return toFamilyCareUpdate(row);
    }
    if (auth.role === 'caretaker' || auth.role === 'nurse' || auth.role === 'doctor') {
      const row = await repo.find(db, { id, caretakerId: auth.userId });
      if (!row) throw notFound();
      return toStaffCareUpdate(row);
    }
    const row = await repo.find(db, { id });
    if (!row) throw notFound();
    // Compared with the same kind: earlier visit reports, or earlier approved sends of the same task.
    const previous = await db.careUpdate.findMany({
      where: { patientId: row.patientId, status: 'approved', id: { not: id }, kind: row.kind, ...(row.kind === 'task' ? { planTaskId: row.planTaskId } : {}) },
      orderBy: [{ visitDate: 'desc' }, { submittedAt: 'desc' }],
      take: PREVIOUS,
      select: careUpdateSelect,
    });
    const detail: CareUpdateDetail = { ...(await toAdminCareUpdate(row)), previous: await Promise.all(previous.map(toAdminCareUpdate)) };
    if (row.kind === 'visit' && row.visitId) {
      const sent = await db.careUpdate.findMany({
        where: { visitId: row.visitId, kind: 'task' },
        orderBy: { submittedAt: 'asc' },
        select: { id: true, status: true, submittedAt: true, withdrawnAt: true, tasks: { take: 1, select: { title: true } } },
      });
      detail.sentTasks = sent.map((t) => ({ _id: t.id, title: t.tasks[0]?.title ?? '', status: t.status, submittedAt: t.submittedAt.toISOString(), withdrawn: t.withdrawnAt !== null }));
    }
    return detail;
  },

  async counts(): Promise<StatusCounts> {
    return countsOf(await repo.countsBy(getDb(), {}));
  },

  /** GET /care-updates/mine: the caller's submissions, newest first. */
  async mine(auth: AuthContext, q: MineQuery): Promise<{ items: StaffCareUpdate[]; pagination: Pagination }> {
    // A withdrawn task ("I did not do this task") no longer needs changes: left out of the rejected filter.
    const where: Prisma.CareUpdateWhereInput = { caretakerId: auth.userId, ...(q.status ? { status: q.status } : {}), ...(q.status === 'rejected' ? { withdrawnAt: null } : {}), ...(q.kind ? { kind: q.kind } : {}) };
    const { rows, total } = await repo.list(getDb(), where, [{ submittedAt: 'desc' }, { id: 'desc' }], q.page, q.limit);
    return { items: await Promise.all(rows.map(toStaffCareUpdate)), pagination: pagination(q.page, q.limit, total) };
  },

  async mineCounts(auth: AuthContext): Promise<StatusCounts> {
    // Withdrawn task updates are not counted (they left "needs changes").
    return countsOf(await repo.countsBy(getDb(), { caretakerId: auth.userId, withdrawnAt: null }));
  },

  /** Submissions (audit create / resubmit) and decisions (approval_records), oldest first. */
  async history(id: string): Promise<CareUpdateHistoryEntry[]> {
    const db = getDb();
    if (!(await db.careUpdate.count({ where: { id } }))) throw notFound();
    const [subs, decisions] = await Promise.all([repo.submissions(db, id), repo.decisions(db, id)]);
    const rows: Array<HistoryRow & { order: number }> = [];
    for (const s of subs) {
      const changes = (s.changes ?? {}) as { version?: unknown; resubmitted?: unknown };
      if (s.action === 'update' && changes.resubmitted !== true) continue;
      rows.push({ action: s.action === 'create' ? 'submitted' : 'resubmitted', at: s.createdAt, version: typeof changes.version === 'number' ? changes.version : 1, actor: s.performedBy, order: 0 });
    }
    for (const d of decisions) {
      rows.push({ action: d.decision, at: d.decidedAt, version: d.version ?? 1, actor: d.decidedBy, reason: d.decision === 'rejected' ? d.reason : null, order: 1 });
    }
    rows.sort((a, b) => a.at.getTime() - b.at.getTime() || a.version - b.version || a.order - b.order);
    return rows.map(toHistoryEntry);
  },
};

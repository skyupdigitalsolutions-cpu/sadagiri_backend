import type { CareUpdate } from '@fc/contracts';
import { getDb, type Tx } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, notFound } from '../../common/errors';
import { isoDay } from '../../common/utils/ist';
import { requestOutboxPublish } from '../../infra/outbox/publisher';
import { careUpdateApproved, careUpdateRejected, type CareUpdateFacts } from './care-update-notices';
import { careUpdatesRepository as repo, type LockedRow } from './care-updates.repository';
import type { RejectInput } from './care-updates.schemas';
import { toAdminCareUpdate } from './care-updates.serializer';

/**
 * The only way a care update leaves pending_approval (besides the caretaker's resubmit of a rejected one).
 * Each command, in one transaction: SELECT … FOR UPDATE, the current-state check (ALREADY_PROCESSED unless
 * pending), the status change guarded by the locked version, an approval_records row, an audit row and the
 * outbox events. Approving twice, or approving after a reject, is ALREADY_PROCESSED.
 */
async function decide(id: string, apply: (tx: Tx, row: LockedRow, facts: CareUpdateFacts, at: Date) => Promise<void>): Promise<CareUpdate> {
  const db = getDb();
  await db.$transaction(async (tx) => {
    const row = await repo.lock(tx, id);
    if (!row) throw notFound();
    if (row.status !== 'pending_approval') throw new AppError('ALREADY_PROCESSED', 'This update was already processed', { details: { status: row.status } });
    const facts: CareUpdateFacts = { id: row.id, kind: row.kind, ...(row.kind === 'task' ? { task: row.tasks[0]?.title ?? '' } : {}), patientId: row.patientId, patientName: row.patient.name, caretakerId: row.caretakerId, caretakerName: row.caretaker.name };
    await apply(tx, row, facts, new Date());
  });
  requestOutboxPublish();
  const row = await repo.find(db, { id });
  if (!row) throw notFound();
  return toAdminCareUpdate(row);
}

async function setStatus(tx: Tx, row: LockedRow, data: { status: 'approved' | 'rejected'; reviewedById: string; reviewedAt: Date; rejectionReason?: string; rejectionCategory?: RejectInput['category'] }): Promise<void> {
  const done = await tx.careUpdate.updateMany({ where: { id: row.id, status: 'pending_approval', version: row.version }, data });
  if (!done.count) throw new AppError('ALREADY_PROCESSED', 'This update was already processed');
}

const label = (row: LockedRow) => `${row.patient.name} · ${isoDay(row.visitDate)}${row.kind === 'task' ? ` · ${row.tasks[0]?.title ?? ''}` : ''}`;

export const careUpdateReview = {
  /** pending_approval → approved: published to the family (care-update:approved to their room). */
  approve(auth: AuthContext, id: string, meta: RequestMeta): Promise<CareUpdate> {
    return decide(id, async (tx, row, facts, at) => {
      await setStatus(tx, row, { status: 'approved', reviewedById: auth.userId, reviewedAt: at });
      await tx.approvalRecord.create({ data: { subjectType: 'care_update', subjectId: row.id, decision: 'approved', version: row.version, decidedById: auth.userId, decidedAt: at } });
      await writeAudit(tx, { action: 'approve', resource: 'care_update', resourceId: row.id, resourceLabel: label(row), performedById: auth.userId, changes: { status: { from: 'pending_approval', to: 'approved' }, version: row.version } }, meta);
      await careUpdateApproved(tx, facts, await repo.family(tx, row.patientId));
    });
  },

  /** pending_approval → rejected with a category and reason, for the caretaker only (never the family). */
  reject(auth: AuthContext, id: string, input: RejectInput, meta: RequestMeta): Promise<CareUpdate> {
    return decide(id, async (tx, row, facts, at) => {
      await setStatus(tx, row, { status: 'rejected', reviewedById: auth.userId, reviewedAt: at, rejectionReason: input.reason, rejectionCategory: input.category });
      await tx.approvalRecord.create({
        data: { subjectType: 'care_update', subjectId: row.id, decision: 'rejected', reason: input.reason, category: input.category, version: row.version, decidedById: auth.userId, decidedAt: at },
      });
      await writeAudit(
        tx,
        { action: 'reject', resource: 'care_update', resourceId: row.id, resourceLabel: label(row), performedById: auth.userId, changes: { status: { from: 'pending_approval', to: 'rejected' }, version: row.version, category: input.category, reason: input.reason } },
        meta,
      );
      await careUpdateRejected(tx, facts, input.reason);
    });
  },
};

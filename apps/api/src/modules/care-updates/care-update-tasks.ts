import type { StaffCareUpdate } from '@fc/contracts';
import { getDb } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, isUniqueViolation, notFound } from '../../common/errors';
import { isUuid } from '../../common/schemas';
import { isoDay } from '../../common/utils/ist';
import { requestOutboxPublish } from '../../infra/outbox/publisher';
import { careUpdateSubmitted, type CareUpdateFacts } from './care-update-notices';
import { assertResubmittable, assertVisitTasks, claimPhotos, CLOCK_SKEW_MS, loadStaffView } from './care-update-submission';
import { careUpdatesRepository as repo, type SubmitVisitRow } from './care-updates.repository';
import { MAX_TASK_PHOTOS, type TaskResubmitInput, type TaskSubmitInput } from './care-updates.schemas';

/**
 * One care plan task sent on its own while the visit runs (ADR 0017). A task update is a care update of kind
 * `task`: one done task row (title and category from the plan), the note, 0–3 photos, no vitals. It goes through
 * the same approval gate as a visit report, and it never ends the visit or checks the caretaker out.
 */

const badTime = () => new AppError('VALIDATION_ERROR', 'The time the task was done isn’t valid', { fieldErrors: { completedAt: 'update.taskTime' } });
const tooManyPhotos = () => new AppError('VALIDATION_ERROR', `At most ${MAX_TASK_PHOTOS} photos per task`, { fieldErrors: { photoIds: 'update.taskPhotos' } });
const alreadySent = (row: { id: string; status: string }) =>
  new AppError('CONFLICT', 'This task was already sent', { details: { careUpdateId: row.id, status: row.status } });

/** A task can be sent once the visit started: in progress, or completed (a late offline send). */
function assertVisitOpenForTasks(v: SubmitVisitRow, completedAt: Date): void {
  if (v.status === 'scheduled') throw new AppError('CONFLICT', 'Check in before sending a task', { details: { status: v.status } });
  if (v.status !== 'in_progress' && v.status !== 'completed') throw new AppError('VISIT_CLOSED', 'This visit is closed', { details: { status: v.status } });
  if (completedAt.getTime() > Date.now() + CLOCK_SKEW_MS) throw badTime();
  // Phone clocks drift: allow the same skew before the check-in.
  if (v.checkInAt && completedAt.getTime() < v.checkInAt.getTime() - CLOCK_SKEW_MS) throw badTime();
}

function checkPhotos(ids: readonly string[]): void {
  if (new Set(ids).size !== ids.length) throw new AppError('VALIDATION_ERROR', 'A photo is listed twice', { fieldErrors: { photoIds: 'update.photoMissing' } });
}

export const careUpdateTasks = {
  /**
   * POST /care-updates/task (staff, idempotent). Own visit only (404), in progress or completed, a task the visit
   * offers. One update per task per visit: a second one → CONFLICT with the existing update's id and status
   * (the phone reloads the visit and shows the real state). The visit row is locked, the unique index is the backstop.
   */
  async submit(auth: AuthContext, input: TaskSubmitInput, meta: RequestMeta): Promise<StaffCareUpdate> {
    if (!isUuid(input.visitId)) throw notFound();
    const db = getDb();
    const visitId = input.visitId.toLowerCase();
    const v = await repo.ownVisit(db, visitId, auth.userId);
    if (!v) throw notFound();
    checkPhotos(input.photoIds);
    assertVisitOpenForTasks(v, input.completedAt);
    const taskId = input.taskId.toLowerCase();

    let id: string;
    try {
      id = await db.$transaction(async (tx) => {
        await repo.lockVisit(tx, v.id);
        const current = await repo.ownVisit(tx, v.id, auth.userId);
        if (!current) throw notFound();
        assertVisitOpenForTasks(current, input.completedAt);
        await assertVisitTasks(tx, current, [{ taskId, title: '', category: 'personal_care', done: true }]);
        const existing = await repo.taskUpdateFor(tx, current.id, taskId);
        if (existing) throw alreadySent(existing);
        const [plan] = await repo.planTasks(tx, current.patientId, [taskId]);
        if (!plan) throw notFound();

        await claimPhotos(tx, auth, input.photoIds);
        const created = await tx.careUpdate.create({
          data: {
            kind: 'task',
            planTaskId: plan.id,
            patientId: current.patientId,
            caretakerId: auth.userId,
            visitId: current.id,
            visitDate: current.date,
            completedAt: input.completedAt,
            notes: input.note,
            clientUpdatedAt: input.clientUpdatedAt,
            status: 'pending_approval',
            tasks: { create: { carePlanTaskId: plan.id, title: plan.title, category: plan.category, done: true, sortOrder: 0 } },
            ...(input.photoIds.length ? { photos: { create: input.photoIds.map((uploadId, i) => ({ uploadId, sortOrder: i })) } } : {}),
          },
          select: { id: true },
        });

        const facts: CareUpdateFacts = { id: created.id, kind: 'task', task: plan.title, patientId: current.patientId, patientName: current.patient.name, caretakerId: auth.userId, caretakerName: current.caretaker.name };
        await careUpdateSubmitted(tx, facts, await repo.activeAdmins(tx), { resubmitted: false, concern: null });
        await writeAudit(
          tx,
          {
            action: 'create',
            resource: 'care_update',
            resourceId: created.id,
            resourceLabel: `${current.patient.name} · ${isoDay(current.date)} · ${plan.title}`,
            performedById: auth.userId,
            changes: { version: 1, status: 'pending_approval', kind: 'task', visitId: current.id, taskId: plan.id, photos: input.photoIds.length },
          },
          meta,
        );
        return created.id;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        const row = await repo.taskUpdateFor(db, visitId, taskId);
        if (row) throw alreadySent(row);
      }
      throw err;
    }
    requestOutboxPublish();
    return loadStaffView(id);
  },

  /**
   * PUT /care-updates/:id/task (staff, idempotent): fix and send again an own rejected task update (also one the
   * caretaker withdrew, which this clears). Same rules as PUT /care-updates/:id: ALREADY_PROCESSED unless rejected,
   * VERSION_CONFLICT on a stale baseVersion or clientUpdatedAt. Earlier photos stay; at most 3 in total.
   */
  async resubmit(auth: AuthContext, id: string, input: TaskResubmitInput, meta: RequestMeta): Promise<StaffCareUpdate> {
    const db = getDb();
    const own = await db.careUpdate.findFirst({ where: { id, caretakerId: auth.userId }, select: { kind: true } });
    if (!own) throw notFound();
    if (own.kind !== 'task') throw new AppError('CONFLICT', 'This is a visit report; correct it with PUT /care-updates/:id', { details: { kind: own.kind } });
    checkPhotos(input.photoIds);

    await db.$transaction(async (tx) => {
      const row = await repo.lock(tx, id);
      if (!row || row.caretakerId !== auth.userId || row.kind !== 'task') throw notFound();
      assertResubmittable(row, input);
      const keep = new Set(row.photos.map((p) => p.uploadId));
      const added = input.photoIds.filter((u) => !keep.has(u));
      if (keep.size + added.length > MAX_TASK_PHOTOS) throw tooManyPhotos();
      if (input.completedAt.getTime() > Date.now() + CLOCK_SKEW_MS) throw badTime();
      await claimPhotos(tx, auth, added);

      const done = await tx.careUpdate.updateMany({
        where: { id, status: 'rejected', version: row.version },
        data: {
          notes: input.note,
          completedAt: input.completedAt,
          clientUpdatedAt: input.clientUpdatedAt,
          withdrawnAt: null,
          status: 'pending_approval',
          version: row.version + 1,
          submittedAt: new Date(),
          reviewedById: null,
          reviewedAt: null,
          rejectionReason: null,
          rejectionCategory: null,
        },
      });
      if (!done.count) throw new AppError('ALREADY_PROCESSED', 'This update was already processed');
      if (added.length) await tx.careUpdatePhoto.createMany({ data: added.map((uploadId, i) => ({ careUpdateId: id, uploadId, sortOrder: keep.size + i })) });

      const task = row.tasks[0]?.title ?? '';
      const facts: CareUpdateFacts = { id, kind: 'task', task, patientId: row.patientId, patientName: row.patient.name, caretakerId: auth.userId, caretakerName: row.caretaker.name };
      await careUpdateSubmitted(tx, facts, await repo.activeAdmins(tx), { resubmitted: true, concern: null });
      await writeAudit(
        tx,
        {
          action: 'update',
          resource: 'care_update',
          resourceId: id,
          resourceLabel: `${row.patient.name} · ${isoDay(row.visitDate)} · ${task}`,
          performedById: auth.userId,
          changes: { resubmitted: true, kind: 'task', status: { from: 'rejected', to: 'pending_approval' }, version: row.version + 1, photos: keep.size + added.length, photosAdded: added.length, ...(row.withdrawnAt ? { withdrawnCleared: true } : {}) },
        },
        meta,
      );
    });
    requestOutboxPublish();
    return loadStaffView(id);
  },

  /**
   * POST /care-updates/:id/withdraw (staff): "I did not do this task" on an own rejected task update. The row stays
   * rejected (its history and the admin's reason are kept) with withdrawn_at set, so it leaves "needs changes" on
   * the phone and in the counts. Sending the task again later reuses the row (PUT /care-updates/:id/task).
   */
  async withdraw(auth: AuthContext, id: string, meta: RequestMeta): Promise<StaffCareUpdate> {
    const db = getDb();
    const own = await db.careUpdate.findFirst({ where: { id, caretakerId: auth.userId }, select: { id: true } });
    if (!own) throw notFound();
    await db.$transaction(async (tx) => {
      const row = await repo.lock(tx, id);
      if (!row || row.caretakerId !== auth.userId) throw notFound();
      if (row.kind !== 'task') throw new AppError('CONFLICT', 'Only a task update can be withdrawn', { details: { kind: row.kind } });
      if (row.status !== 'rejected') throw new AppError('ALREADY_PROCESSED', 'Only a task update that needs changes can be withdrawn', { details: { status: row.status } });
      if (row.withdrawnAt) return; // already withdrawn: nothing to do
      const at = new Date();
      await tx.careUpdate.updateMany({ where: { id, status: 'rejected', withdrawnAt: null }, data: { withdrawnAt: at } });
      await writeAudit(
        tx,
        {
          action: 'update',
          resource: 'care_update',
          resourceId: id,
          resourceLabel: `${row.patient.name} · ${isoDay(row.visitDate)} · ${row.tasks[0]?.title ?? ''}`,
          performedById: auth.userId,
          changes: { withdrawn: true, kind: 'task', withdrawnAt: at.toISOString(), version: row.version },
        },
        meta,
      );
    });
    return loadStaffView(id);
  },
};

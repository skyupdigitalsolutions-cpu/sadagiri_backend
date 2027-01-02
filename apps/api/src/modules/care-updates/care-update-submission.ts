import type { Severity, StaffCareUpdate } from '@fc/contracts';
import { getDb, type Db, type Tx } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, isUniqueViolation, notFound } from '../../common/errors';
import { isUuid } from '../../common/schemas';
import { istInstant, isoDay } from '../../common/utils/ist';
import type { Prisma } from '../../generated/prisma/client';
import { requestOutboxPublish } from '../../infra/outbox/publisher';
import { raiseConcernAlert } from '../alerts/concern-alerts';
import { uploadClaims } from '../uploads/uploads.service';
import { visitCompleted } from '../visits/visit-notices';
import { tasksForVisit } from '../visits/visit-tasks';
import { visitsRepository } from '../visits/visits.repository';
import { careUpdateSubmitted, type CareUpdateFacts } from './care-update-notices';
import { careUpdatesRepository as repo, type LockedRow, type SubmitVisitRow } from './care-updates.repository';
import { checkContent, type CareUpdateContent, type CareUpdateResubmitInput, type CareUpdateSubmitInput } from './care-updates.schemas';
import { toStaffCareUpdate } from './care-updates.serializer';

/** Phone clocks drift: a check-out up to this far ahead of the server is accepted. */
export const CLOCK_SKEW_MS = 5 * 60_000;
const PHOTO_CONTEXTS = ['care_update_photo'] as const;
/** checkCareUpdate's limit, applied to kept + new photos on a resubmission. */
const MAX_PHOTOS = 5;

const visitClosed = (status: string) => new AppError('VISIT_CLOSED', 'This visit already has a care update, or it is closed', { details: { status } });
const badTime = () => new AppError('VALIDATION_ERROR', 'The check-out time isn’t valid', { fieldErrors: { checkOutAt: 'visit.checkInTime' } });

/** Column values for the content of an update (vitals, nutrition, mobility, notes). */
function contentColumns(c: CareUpdateContent) {
  const v = c.vitals;
  const oneDecimal = (n: number | null | undefined) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);
  return {
    temperatureF: oneDecimal(v.temperatureF),
    pulse: v.pulse ?? null,
    bpSystolic: v.systolic ?? null,
    bpDiastolic: v.diastolic ?? null,
    spo2: v.spo2 ?? null,
    weightKg: oneDecimal(v.weightKg),
    bloodSugar: v.bloodSugar ?? null,
    nutrition: c.nutrition as unknown as Prisma.InputJsonObject,
    mobility: c.mobility as unknown as Prisma.InputJsonObject,
    notes: c.notes,
    clientUpdatedAt: c.clientUpdatedAt,
  };
}

/** Task snapshot: title and category from the plan task (assertVisitTasks has checked the ids); as sent only for a task the plan no longer has. */
async function taskRows(tx: Tx, patientId: string, tasks: CareUpdateContent['tasks']) {
  const plan = new Map((await repo.planTasks(tx, patientId, tasks.map((t) => t.taskId).filter(isUuid))).map((t) => [t.id, t]));
  return tasks.map((t, i) => {
    const p = plan.get(t.taskId);
    return { carePlanTaskId: p?.id ?? null, title: p?.title ?? t.title, category: p?.category ?? t.category, done: t.done, sortOrder: i };
  });
}

const taskNotInVisit = (taskId: string) =>
  new AppError('VALIDATION_ERROR', 'A task is not part of this visit’s care plan. Refresh the visit and try again', { fieldErrors: { tasks: 'update.taskNotInVisit' }, details: { taskId } });

/**
 * Every submitted task must be one the visit offers (tasksForVisit: plan + frequency), each at most once.
 * `alsoAllowed`: on a resubmission, plan tasks already in the update's snapshot stay valid even if the plan
 * changed after the first submission.
 */
export async function assertVisitTasks(
  tx: Tx,
  visit: { id: string; patientId: string; date: Date; startTime: Date } | null,
  tasks: CareUpdateContent['tasks'],
  alsoAllowed: readonly string[] = [],
): Promise<void> {
  const offered = visit ? (await tasksForVisit(tx, visit)).tasks.map((t) => t._id) : [];
  const allowed = new Set([...offered, ...alsoAllowed].map((id) => id.toLowerCase()));
  const seen = new Set<string>();
  for (const t of tasks) {
    const id = t.taskId.toLowerCase();
    if (!allowed.has(id) || seen.has(id)) throw taskNotInVisit(t.taskId);
    seen.add(id);
  }
}

/**
 * Photos: uploads with context care_update_photo, uploaded by the caller, not attached to anything yet
 * (uploadClaims), then marked attached.
 */
export async function claimPhotos(tx: Tx, auth: AuthContext, fresh: readonly string[]): Promise<void> {
  for (const id of fresh) await uploadClaims.require(tx, id, { ownerId: auth.userId, contexts: PHOTO_CONTEXTS, field: 'photoIds', errorKey: 'update.photoMissing' });
  if (fresh.length) await uploadClaims.attach(tx, fresh, auth.userId);
}

const sameConcern = (a: { severity: Severity; description: string } | undefined, b: { severity: Severity; description: string } | null) =>
  !!a && !!b && a.severity === b.severity && a.description.trim() === b.description.trim();

export async function loadStaffView(id: string): Promise<StaffCareUpdate> {
  const row = await repo.find(getDb(), { id });
  if (!row) throw notFound();
  return toStaffCareUpdate(row);
}

/**
 * A task already sent on its own (ADR 0017) and pending or approved counts as done in the visit report, even if the
 * phone sends done=false (an older draft, another phone). A sent task the phone left out is added as done.
 */
async function withSentTasksDone<T extends Pick<CareUpdateContent, 'tasks'>>(db: Db, visitId: string, input: T): Promise<T> {
  const sent = (await repo.taskUpdatesOfVisit(db, visitId)).filter((u) => u.status !== 'rejected' && u.planTaskId).map((u) => u.planTaskId as string);
  if (!sent.length) return input;
  const set = new Set(sent);
  const tasks = input.tasks.map((t) => (set.has(t.taskId.toLowerCase()) ? { ...t, done: true } : t));
  const listed = new Set(input.tasks.map((t) => t.taskId.toLowerCase()));
  const missing = sent.filter((id) => !listed.has(id));
  if (missing.length) {
    const visit = await db.visit.findUnique({ where: { id: visitId }, select: { patientId: true } });
    const plan = visit ? await repo.planTasks(db, visit.patientId, missing) : [];
    for (const p of plan) tasks.push({ taskId: p.id, title: p.title, category: p.category, done: true });
  }
  return { ...input, tasks };
}

export const careUpdateSubmission = {
  /**
   * POST /care-updates (staff). Own visit only (404 otherwise), checked in (in_progress) or completed. One live
   * update per visit: a pending or approved one → VISIT_CLOSED (care-mobile mock). Submitting on an in-progress
   * visit also checks it out at `checkOutAt`, as care-mobile never calls check-out on its own (ADR 0010).
   */
  async submit(auth: AuthContext, raw: CareUpdateSubmitInput, meta: RequestMeta): Promise<StaffCareUpdate> {
    if (!isUuid(raw.visitId)) throw notFound();
    const db = getDb();
    const v = await repo.ownVisit(db, raw.visitId.toLowerCase(), auth.userId);
    if (!v) throw notFound();
    const input = await withSentTasksDone(db, v.id, raw);
    checkContent(input, auth.role === 'nurse');
    preflight(v, input.checkOutAt);

    let id: string;
    try {
      id = await db.$transaction(async (tx) => {
        await repo.lockVisit(tx, v.id);
        const current = await repo.ownVisit(tx, v.id, auth.userId);
        if (!current) throw notFound();
        preflight(current, input.checkOutAt);
        const live = await repo.liveForVisit(tx, v.id);
        if (live) throw visitClosed(live.status);
        await assertVisitTasks(tx, current, input.tasks);

        await claimPhotos(tx, auth, input.photoIds);
        const completes = current.status === 'in_progress';
        const created = await tx.careUpdate.create({
          data: {
            patientId: current.patientId,
            caretakerId: auth.userId,
            visitId: current.id,
            visitDate: current.date,
            checkInAt: current.checkInAt ?? input.checkInAt,
            checkOutAt: completes ? input.checkOutAt : (current.checkOutAt ?? input.checkOutAt),
            withinRadius: current.withinRadius,
            ...contentColumns(input),
            status: 'pending_approval',
            tasks: { create: await taskRows(tx, current.patientId, input.tasks) },
            ...(input.concern ? { concerns: { create: { severity: input.concern.severity, description: input.concern.description } } } : {}),
            ...(input.photoIds.length ? { photos: { create: input.photoIds.map((uploadId, i) => ({ uploadId, sortOrder: i })) } } : {}),
          },
          select: { id: true },
        });

        if (completes) await completeVisit(tx, auth, current, input.checkOutAt, meta);
        const facts: CareUpdateFacts = { id: created.id, kind: 'visit', patientId: current.patientId, patientName: current.patient.name, caretakerId: auth.userId, caretakerName: current.caretaker.name };
        let alert: { id: string; reference: string } | null = null;
        if (input.concern) alert = await raiseConcernAlert(tx, concernFacts(facts, current.id, input.concern), await doctorOf(tx, current.patientId));
        await careUpdateSubmitted(tx, facts, await repo.activeAdmins(tx), { resubmitted: false, concern: input.concern?.severity ?? null });
        await writeAudit(
          tx,
          {
            action: 'create',
            resource: 'care_update',
            resourceId: created.id,
            resourceLabel: `${current.patient.name} · ${isoDay(current.date)}`,
            performedById: auth.userId,
            changes: { version: 1, status: 'pending_approval', visitId: current.id, photos: input.photoIds.length, concern: input.concern?.severity ?? null, alert: alert?.reference ?? null },
          },
          meta,
        );
        return created.id;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw visitClosed('pending_approval');
      throw err;
    }
    requestOutboxPublish();
    return loadStaffView(id);
  },

  /**
   * PUT /care-updates/:id (staff): fix and resubmit an own rejected update. Not own → 404; not rejected →
   * ALREADY_PROCESSED; baseVersion ≠ version, or a draft last changed before the rejection → VERSION_CONFLICT.
   * Content is replaced (tasks, vitals, notes, concern; photos are kept and new ones added), the review cleared
   * (kept in approval_records), version + 1, back to pending.
   */
  async resubmit(auth: AuthContext, id: string, raw: CareUpdateResubmitInput, meta: RequestMeta): Promise<StaffCareUpdate> {
    const db = getDb();
    const own = await db.careUpdate.findFirst({ where: { id, caretakerId: auth.userId }, select: { id: true, kind: true, visitId: true } });
    if (!own) throw notFound();
    if (own.kind !== 'visit') throw new AppError('CONFLICT', 'This is a task update; fix it with PUT /care-updates/:id/task', { details: { kind: own.kind } });
    const input = own.visitId ? await withSentTasksDone(db, own.visitId, raw) : raw;
    checkContent(input, auth.role === 'nurse');

    try {
      await db.$transaction(async (tx) => {
        const row = await repo.lock(tx, id);
        if (!row || row.caretakerId !== auth.userId || row.kind !== 'visit') throw notFound();
        assertResubmittable(row, input);

        // Photos from the earlier submission stay attached (care-mobile: "Photos from the first submission stay
        // attached. Add new ones if admin asked for them."; its draft never resends them). photoIds adds new ones.
        const keep = new Set(row.photos.map((p) => p.uploadId));
        const added = input.photoIds.filter((u) => !keep.has(u));
        if (keep.size + added.length > MAX_PHOTOS) throw new AppError('VALIDATION_ERROR', 'At most 5 photos per update', { fieldErrors: { photoIds: 'update.photos' } });
        const visit = row.visitId ? await tx.visit.findUnique({ where: { id: row.visitId }, select: { id: true, patientId: true, date: true, startTime: true } }) : null;
        const snapshot = await tx.careUpdateTask.findMany({ where: { careUpdateId: id, carePlanTaskId: { not: null } }, select: { carePlanTaskId: true } });
        await assertVisitTasks(tx, visit, input.tasks, snapshot.flatMap((t) => (t.carePlanTaskId ? [t.carePlanTaskId] : [])));
        await claimPhotos(tx, auth, added);
        await tx.careUpdateTask.deleteMany({ where: { careUpdateId: id } });
        await tx.careUpdateConcern.deleteMany({ where: { careUpdateId: id } });

        const done = await tx.careUpdate.updateMany({
          where: { id, status: 'rejected', version: row.version },
          data: {
            ...contentColumns(input),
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
        await tx.careUpdateTask.createMany({ data: (await taskRows(tx, row.patientId, input.tasks)).map((t) => ({ ...t, careUpdateId: id })) });
        if (input.concern) await tx.careUpdateConcern.create({ data: { careUpdateId: id, severity: input.concern.severity, description: input.concern.description } });
        if (added.length) await tx.careUpdatePhoto.createMany({ data: added.map((uploadId, i) => ({ careUpdateId: id, uploadId, sortOrder: keep.size + i })) });

        const facts: CareUpdateFacts = { id, kind: 'visit', patientId: row.patientId, patientName: row.patient.name, caretakerId: auth.userId, caretakerName: row.caretaker.name };
        // A concern that is new or changed raises an alert; the same concern sent again does not raise a second one.
        let alert: { id: string; reference: string } | null = null;
        if (input.concern && !sameConcern(row.concerns[0], input.concern)) alert = await raiseConcernAlert(tx, concernFacts(facts, row.visitId, input.concern), await doctorOf(tx, row.patientId));
        await careUpdateSubmitted(tx, facts, await repo.activeAdmins(tx), { resubmitted: true, concern: input.concern?.severity ?? null });
        await writeAudit(
          tx,
          {
            action: 'update',
            resource: 'care_update',
            resourceId: id,
            resourceLabel: `${row.patient.name} · ${isoDay(row.visitDate)}`,
            performedById: auth.userId,
            changes: { resubmitted: true, status: { from: 'rejected', to: 'pending_approval' }, version: row.version + 1, photos: keep.size + added.length, photosAdded: added.length, concern: input.concern?.severity ?? null, alert: alert?.reference ?? null },
          },
          meta,
        );
      });
    } catch (err) {
      // Another live update was submitted for the same visit after the rejection.
      if (isUniqueViolation(err)) throw visitClosed('pending_approval');
      throw err;
    }
    requestOutboxPublish();
    return loadStaffView(id);
  },
};

/** in_progress or completed, and a check-out time that is not in the future or before the check-in. */
function preflight(v: SubmitVisitRow, checkOutAt: Date): void {
  if (v.status === 'scheduled') throw new AppError('CONFLICT', 'Check in before submitting the care update', { details: { status: v.status } });
  if (v.status !== 'in_progress' && v.status !== 'completed') throw visitClosed(v.status);
  if (v.status === 'in_progress') {
    if (checkOutAt.getTime() > Date.now() + CLOCK_SKEW_MS) throw badTime();
    if (v.checkInAt && checkOutAt.getTime() < v.checkInAt.getTime()) throw badTime();
  }
}

export function assertResubmittable(row: Pick<LockedRow, 'status' | 'version' | 'reviewedAt'>, input: Pick<CareUpdateResubmitInput, 'baseVersion' | 'clientUpdatedAt'>): void {
  if (row.status !== 'rejected') throw new AppError('ALREADY_PROCESSED', 'Only a rejected update can be resubmitted', { details: { status: row.status } });
  if (input.baseVersion !== row.version) throw new AppError('VERSION_CONFLICT', 'This update changed since you opened it', { details: { version: row.version } });
  if (row.reviewedAt && input.clientUpdatedAt.getTime() < row.reviewedAt.getTime()) {
    throw new AppError('VERSION_CONFLICT', 'Your draft was last changed before the update was rejected; reopen it from the feedback', { details: { version: row.version, rejectedAt: row.reviewedAt.toISOString() } });
  }
}

async function completeVisit(tx: Tx, auth: AuthContext, v: SubmitVisitRow, at: Date, meta: RequestMeta): Promise<void> {
  const done = await tx.visit.updateMany({ where: { id: v.id, status: 'in_progress' }, data: { status: 'completed', checkOutAt: at, version: { increment: 1 } } });
  if (!done.count) throw new AppError('CONFLICT', 'The visit changed; refresh and try again');
  const family = await visitsRepository.familyOf(tx, v.patientId);
  await visitCompleted(
    tx,
    { id: v.id, patientId: v.patientId, patientName: v.patient.name, staffId: v.caretaker.id, staffName: v.caretaker.name, start: istInstant(v.date, v.startTime), end: istInstant(v.date, v.endTime) },
    at,
    family.map((f) => f.familyUserId),
  );
  await writeAudit(
    tx,
    {
      action: 'status_change',
      resource: 'visit',
      resourceId: v.id,
      resourceLabel: `${v.patient.name} · ${isoDay(v.date)}`,
      performedById: auth.userId,
      changes: { status: { from: 'in_progress', to: 'completed' }, checkOutAt: at.toISOString(), via: 'care_update' },
    },
    meta,
  );
}

function concernFacts(u: CareUpdateFacts, visitId: string | null, concern: { severity: Severity; description: string }) {
  return { careUpdateId: u.id, visitId, patientId: u.patientId, patientName: u.patientName, reporterId: u.caretakerId, reporterName: u.caretakerName, severity: concern.severity, description: concern.description };
}

async function doctorOf(tx: Tx, patientId: string): Promise<string | null> {
  return (await visitsRepository.assignedDoctor(tx, patientId))?.staff.id ?? null;
}

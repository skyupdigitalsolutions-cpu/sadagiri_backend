import { randomUUID } from 'node:crypto';
import type { Visit } from '@fc/contracts';
import { getDb, type Db, type Tx } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, isExclusionViolation, notFound } from '../../common/errors';
import { dayOf, istInstant, isoDay, timeOf } from '../../common/utils/ist';
import type { AssignmentRole } from '../../generated/prisma/enums';
import { requestOutboxPublish } from '../../infra/outbox/publisher';
import { toVisit, visitClock, visitSelect } from './visit.serializer';
import { careTeamChanged, visitCancelled, visitScheduled, type VisitFacts } from './visit-notices';
import { visitsRepository as repo } from './visits.repository';
import type { VisitCreateInput } from './visits.schemas';

const DAY_MS = 86_400_000;
/** Visits can be entered up to a day after the fact (packages/validation visitSchema: visit.past). */
const BACKDATE_MS = DAY_MS;
const OVERLAP_CONSTRAINT = 'visits_no_caretaker_overlap';

/**
 * The dates of a schedule: the first date, then every day / weekday (Mon–Fri) / same weekday up to and
 * including `until` (admin-web's mock; the first date is kept even if it falls on a weekend).
 */
export function scheduleDates(first: string, recurring: VisitCreateInput['recurring']): Date[] {
  const start = dayOf(first);
  const dates = [start];
  if (!recurring) return dates;
  const until = dayOf(recurring.until).getTime();
  for (let t = start.getTime() + DAY_MS; t <= until; t += DAY_MS) {
    const d = new Date(t);
    const dow = d.getUTCDay();
    if (recurring.frequency === 'weekdays' && (dow === 0 || dow === 6)) continue;
    if (recurring.frequency === 'weekly' && dow !== start.getUTCDay()) continue;
    dates.push(d);
  }
  return dates;
}

type Clash = Awaited<ReturnType<typeof repo.clashes>>[number];

/** VISIT_OVERLAP with the clashing dates and the first clashing visit (as GET /visits/check-overlap shows it). */
function overlap(clashes: readonly Clash[]): AppError {
  const first = clashes[0];
  return new AppError('VISIT_OVERLAP', 'The staff member already has a visit at this time', {
    details: {
      dates: [...new Set(clashes.map((c) => isoDay(c.date)))],
      ...(first
        ? { visit: { _id: first.id, patient: first.patient.name, start: istInstant(first.date, first.startTime).toISOString(), end: istInstant(first.date, first.endTime).toISOString() } }
        : {}),
    },
  });
}

const unavailable = (details: Record<string, unknown>) =>
  new AppError('VALIDATION_ERROR', 'This person can’t take visits on that date', { fieldErrors: { caretakerId: 'visit.caretakerUnavailable' }, details });

async function familyIds(db: Db | Tx, patientId: string): Promise<string[]> {
  return (await repo.familyOf(db, patientId)).map((l) => l.familyUserId);
}

export const visitScheduling = {
  /**
   * Schedules one visit or a series (one row per date, sharing a recurrence_id, in one transaction).
   * Any clash → VISIT_OVERLAP and nothing is created. Scheduling is also how staff are assigned: the first
   * visit with a patient opens a current patient_assignments row (role = the staff member's designation).
   */
  async create(auth: AuthContext, input: VisitCreateInput, meta: RequestMeta): Promise<{ created: number; first: Visit }> {
    const db = getDb();
    const start = timeOf(input.startTime);
    const end = timeOf(input.endTime);
    if (istInstant(dayOf(input.date), start).getTime() < Date.now() - BACKDATE_MS) {
      throw new AppError('VALIDATION_ERROR', 'Visits can’t be scheduled more than a day in the past', { fieldErrors: { date: 'visit.past' } });
    }

    const [patient, staff] = await Promise.all([repo.findPatient(db, input.patientId), repo.findStaff(db, input.caretakerId)]);
    if (!patient || patient.status !== 'active') throw new AppError('NOT_FOUND', 'Patient not found', { fieldErrors: { patientId: 'family.patient' } });
    if (!staff) throw new AppError('NOT_FOUND', 'Staff member not found', { fieldErrors: { caretakerId: 'visit.caretaker' } });

    const dates = scheduleDates(input.date, input.recurring);
    if (staff.accountStatus !== 'active') throw unavailable({ reason: 'inactive', status: staff.accountStatus });
    const onLeave = staff.onLeaveUntil ? dates.filter((d) => d.getTime() <= (staff.onLeaveUntil as Date).getTime()) : [];
    if (onLeave.length) throw unavailable({ reason: 'on_leave', onLeaveUntil: isoDay(staff.onLeaveUntil as Date), dates: onLeave.map(isoDay) });

    const clashes = await repo.clashes(db, staff.id, dates, start, end);
    if (clashes.length) throw overlap(clashes);

    const recurrenceId = input.recurring ? randomUUID() : null;
    let firstRow;
    try {
      firstRow = await db.$transaction(async (tx) => {
        const rows = await tx.visit.createManyAndReturn({
          data: dates.map((date) => ({
            patientId: patient.id,
            caretakerId: staff.id,
            date,
            startTime: start,
            endTime: end,
            recurrenceId,
            internalNotes: input.notes,
            createdById: auth.userId,
          })),
          select: { id: true, date: true },
        });
        const firstId = rows.reduce((a, b) => (b.date < a.date ? b : a)).id;

        // ON CONFLICT DO NOTHING: the partial unique index keeps one current assignment per patient + staff member.
        const assigned = await tx.patientAssignment.createMany({
          data: [{ patientId: patient.id, staffId: staff.id, role: (staff.designation ?? staff.role) as AssignmentRole, assignedById: auth.userId }],
          skipDuplicates: true,
        });
        if (assigned.count) await careTeamChanged(tx, patient.id, patient.id);

        const first = await tx.visit.findUniqueOrThrow({ where: { id: firstId }, select: visitSelect });
        const facts: VisitFacts = { id: first.id, patientId: patient.id, patientName: patient.name, staffId: staff.id, staffName: staff.name, start: istInstant(first.date, start), end: istInstant(first.date, end) };
        const last = dates[dates.length - 1] as Date;
        await visitScheduled(tx, facts, input.recurring ? { frequency: input.recurring.frequency, until: istInstant(last, start), count: rows.length } : null, await familyIds(tx, patient.id));
        await writeAudit(
          tx,
          {
            action: 'create',
            resource: 'visit',
            resourceId: first.id,
            resourceLabel: `${patient.name} · ${isoDay(first.date)} ${input.startTime}`,
            performedById: auth.userId,
            changes: {
              patientId: patient.id,
              caretakerId: staff.id,
              count: rows.length,
              ...(recurrenceId ? { recurrenceId, frequency: input.recurring?.frequency ?? null, from: isoDay(dates[0] as Date), until: isoDay(last) } : {}),
              ...(assigned.count ? { assigned: true } : {}),
            },
          },
          meta,
        );
        return { first, count: rows.length };
      });
    } catch (err) {
      // Another visit took the slot between the check and the insert (exclusion constraint).
      if (isExclusionViolation(err, OVERLAP_CONSTRAINT)) throw overlap(await repo.clashes(db, staff.id, dates, start, end));
      throw err;
    }
    requestOutboxPublish();
    return { created: firstRow.count, first: toVisit(firstRow.first, await visitClock()) };
  },

  /** Admin: scheduled visits only (in progress → CONFLICT; completed, missed or cancelled → VISIT_CLOSED). */
  async cancel(auth: AuthContext, id: string, reason: string, meta: RequestMeta): Promise<{ status: string }> {
    const db = getDb();
    const v = await repo.findForAdmin(db, id);
    if (!v) throw notFound();
    const refuse = (status: string) =>
      status === 'in_progress'
        ? new AppError('CONFLICT', 'This visit is in progress', { details: { status } })
        : new AppError('VISIT_CLOSED', 'This visit can no longer be cancelled', { details: { status } });
    if (v.status !== 'scheduled') throw refuse(v.status);

    await db.$transaction(async (tx) => {
      const done = await tx.visit.updateMany({
        where: { id, status: 'scheduled' },
        data: { status: 'cancelled', cancellationReason: reason, cancelledById: auth.userId, version: { increment: 1 } },
      });
      if (!done.count) {
        const now = await tx.visit.findUnique({ where: { id }, select: { status: true } });
        throw refuse(now?.status ?? 'cancelled');
      }
      const facts: VisitFacts = { id, patientId: v.patientId, patientName: v.patient.name, staffId: v.caretakerId, staffName: v.caretaker.name, start: istInstant(v.date, v.startTime), end: istInstant(v.date, v.endTime) };
      await visitCancelled(tx, facts, reason, await familyIds(tx, v.patientId));
      await writeAudit(
        tx,
        { action: 'status_change', resource: 'visit', resourceId: id, resourceLabel: `${v.patient.name} · ${isoDay(v.date)}`, performedById: auth.userId, changes: { status: { from: 'scheduled', to: 'cancelled' }, reason } },
        meta,
      );
    });
    requestOutboxPublish();
    return { status: 'cancelled' };
  },
};

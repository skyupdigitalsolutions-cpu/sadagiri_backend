import { z } from 'zod';
import { ALERT_STATUSES, SEVERITIES, type Alert, type AlertAssignee, type AlertStatus, type EmergencyReportResponse, type Pagination, type StaffAlertDetail } from '@fc/contracts';
import { getDb, type Tx } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, notFound } from '../../common/errors';
import { pagination } from '../../common/http';
import { allOr, isUuid, pageQueryShape } from '../../common/schemas';
import { requestOutboxPublish } from '../../infra/outbox/publisher';
import { recipients } from '../notifications/recipients';
import { assignedTo } from '../patients/patients.repository';
import { uploadClaims } from '../uploads/uploads.service';
import { alertAssigned, alertResolved, alertStatusChanged, emergencyReported, type AlertFacts, type Person } from './alert-notices';
import { alertSelect, staffAlertSelect, toAlert, toStaffAlertDetail, type AlertRow } from './alerts.serializer';
import { nextAlertReference } from './concern-alerts';

/* ───────────── Schemas ───────────── */

const ACTIVE: AlertStatus[] = ['open', 'assigned', 'in_progress'];

/** AlertListQuery (+ search, sort from PageQuery). `open` and `active` both mean open/assigned/in progress (admin-web's mock). */
export const alertListQuery = z.object({
  ...pageQueryShape,
  severity: allOr(SEVERITIES),
  status: z
    .union([z.enum(ALERT_STATUSES), z.literal('active'), z.literal('all'), z.literal('')])
    .optional()
    .transform((v) => (v === 'all' || v === '' ? undefined : v)),
});
type AlertListQuery = z.output<typeof alertListQuery>;

export const assignBody = z.object({
  assignedTo: z.string({ message: 'alert.assignee' }).trim().min(1, 'alert.assignee'),
  note: z
    .string()
    .trim()
    .max(500, 'maxLength')
    .optional()
    .transform((v) => (v ? v : undefined)),
});
type AssignInput = z.output<typeof assignBody>;

export const statusBody = z.object({
  status: z.enum(ALERT_STATUSES, { message: 'VALIDATION_ERROR' }),
  resolutionNotes: z
    .string()
    .trim()
    .max(2000, 'maxLength')
    .optional()
    .transform((v) => (v ? v : undefined)),
});
type StatusInput = z.output<typeof statusBody>;

export const emergencyBody = z.object({
  patientId: z.string({ message: 'emergency.patient' }).trim().min(1, 'emergency.patient'),
  visitId: z.string().trim().nullable().optional(),
  severity: z.enum(SEVERITIES, { message: 'emergency.severity' }),
  description: z.string({ message: 'emergency.description' }).trim().min(10, 'emergency.description').max(2000, 'maxLength'),
  photoIds: z
    .array(z.string().trim())
    .max(5, 'emergency.photos')
    .default([])
    .refine((ids) => new Set(ids).size === ids.length, 'emergency.photoMissing'),
  location: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracy: z.number().nullable().optional() }).nullable().optional(),
});
type EmergencyInput = z.output<typeof emergencyBody>;

/* ───────────── Rules ───────────── */

/**
 * Allowed status moves: open → assigned → in_progress → resolved → closed; assigned may be skipped. Anything
 * else (backwards, skipping a step, the same status) → 409 CONFLICT.
 */
const MOVES: Record<AlertStatus, readonly AlertStatus[]> = {
  open: ['assigned', 'in_progress'],
  assigned: ['in_progress'],
  in_progress: ['resolved'],
  resolved: ['closed'],
  closed: [],
};
const RESOLUTION_MIN = 10;
/**
 * Who an alert can be assigned to: an active admin, or an active doctor / nurse currently assigned to the alert's
 * patient (GET /alerts/:id/assignees lists exactly these).
 */
function assigneeWhere(patientId: string): Prisma.UserWhereInput {
  return {
    accountStatus: 'active',
    OR: [{ role: { in: ['admin', 'super_admin'] } }, { role: { in: ['doctor', 'nurse'] }, assignments: { some: { patientId, unassignedAt: null } } }],
  };
}
const ASSIGNEE_ORDER: Record<string, number> = { super_admin: 0, admin: 0, doctor: 1, nurse: 2 };
const SEVERITY_SORT: Record<string, Prisma.SortOrder> = { asc: 'desc', desc: 'asc' }; // enum order is low → critical; "severity:asc" = most severe first (admin-web)
const EMERGENCY_TITLE = 'Emergency reported'; // care-mobile's mock

const factsOf = (row: AlertRow): AlertFacts => ({ id: row.id, reference: row.reference, source: row.source, patientId: row.patientId, patientName: row.patient.name, severity: row.severity, title: row.title, reportedById: row.reportedById });
const label = (row: AlertRow) => `${row.reference} · ${row.patient.name}`;

async function lock(tx: Tx, id: string): Promise<AlertRow | null> {
  await tx.$queryRaw`SELECT id FROM alerts WHERE id = ${id}::uuid FOR UPDATE`;
  return tx.alert.findUnique({ where: { id }, select: alertSelect });
}

/** Runs one admin command on a locked alert, then publishes and returns the fresh Alert. */
async function command(id: string, apply: (tx: Tx, row: AlertRow) => Promise<void>): Promise<Alert> {
  const db = getDb();
  await db.$transaction(async (tx) => {
    const row = await lock(tx, id);
    if (!row) throw notFound();
    await apply(tx, row);
  });
  requestOutboxPublish();
  const row = await db.alert.findUnique({ where: { id }, select: alertSelect });
  if (!row) throw notFound();
  return toAlert(row);
}

function orderOf(sort: string | undefined): Prisma.AlertOrderByWithRelationInput[] {
  const [field, rawDir] = (sort ?? '').split(':');
  const dir: Prisma.SortOrder = rawDir === 'asc' ? 'asc' : 'desc';
  const tail: Prisma.AlertOrderByWithRelationInput[] = [{ createdAt: 'desc' }, { id: 'desc' }];
  switch (field) {
    case 'severity':
      return [{ severity: SEVERITY_SORT[dir] ?? 'asc' }, ...tail];
    case 'patient':
      return [{ patient: { name: dir } }, ...tail];
    case 'status':
      return [{ status: dir }, ...tail];
    case 'reporter':
      return [{ reportedBy: { name: dir } }, ...tail];
    case 'createdAt':
      return [{ createdAt: dir }, { id: dir }];
    default:
      return tail;
  }
}

export const alertsService = {
  /** GET /alerts (admin): concerns and emergencies, filtered by status (or active), severity and search. */
  async list(q: AlertListQuery): Promise<{ items: Alert[]; pagination: Pagination }> {
    const db = getDb();
    const and: Prisma.AlertWhereInput[] = [];
    if (q.status === 'active' || q.status === 'open') and.push({ status: { in: ACTIVE } });
    else if (q.status) and.push({ status: q.status });
    if (q.severity) and.push({ severity: q.severity });
    if (q.search) and.push({ OR: [{ patient: { name: { contains: q.search, mode: 'insensitive' } } }, { title: { contains: q.search, mode: 'insensitive' } }, { reference: { contains: q.search, mode: 'insensitive' } }] });
    const where: Prisma.AlertWhereInput = { AND: and };
    const [rows, total] = await Promise.all([db.alert.findMany({ where, orderBy: orderOf(q.sort), skip: (q.page - 1) * q.limit, take: q.limit, select: alertSelect }), db.alert.count({ where })]);
    return { items: rows.map(toAlert), pagination: pagination(q.page, q.limit, total) };
  },

  /** GET /alerts/:id (staff): an alert they reported, or one about a patient assigned to them now. Else 404. */
  async assignees(id: string): Promise<AlertAssignee[]> {
    const db = getDb();
    const alert = await db.alert.findUnique({ where: { id }, select: { patientId: true } });
    if (!alert) throw notFound('Alert not found');
    const users = await db.user.findMany({ where: assigneeWhere(alert.patientId), orderBy: [{ name: 'asc' }, { id: 'asc' }], select: { id: true, name: true, role: true } });
    return users
      .map((u) => ({ _id: u.id, name: u.name, role: u.role as AlertAssignee['role'] }))
      .sort((a, b) => (ASSIGNEE_ORDER[a.role] ?? 9) - (ASSIGNEE_ORDER[b.role] ?? 9));
  },

  async staffDetail(auth: AuthContext, id: string): Promise<StaffAlertDetail> {
    const row = await getDb().alert.findFirst({ where: { id, OR: [{ reportedById: auth.userId }, { patient: assignedTo(auth.userId) }] }, select: staffAlertSelect });
    if (!row) throw notFound();
    return toStaffAlertDetail(row);
  },

  /**
   * PUT /alerts/:id/assign (admin): to an active admin or care team member. open → assigned (later statuses are
   * kept; resolved/closed alerts can't be reassigned). alert_events row, audit row, alert:status-changed,
   * emergency_assigned to the assignee (and, for an emergency, to the reporter).
   */
  assign(auth: AuthContext, id: string, input: AssignInput, meta: RequestMeta): Promise<Alert> {
    return command(id, async (tx, row) => {
      const assignee = isUuid(input.assignedTo) ? await tx.user.findFirst({ where: { id: input.assignedTo.toLowerCase(), ...assigneeWhere(row.patientId) }, select: { id: true, name: true, role: true } }) : null;
      if (!assignee) throw new AppError('VALIDATION_ERROR', 'Choose an active staff member', { fieldErrors: { assignedTo: 'alert.assignee' } });
      if (row.status === 'resolved' || row.status === 'closed') throw new AppError('CONFLICT', 'A resolved alert cannot be reassigned', { details: { status: row.status } });
      const status: AlertStatus = row.status === 'open' ? 'assigned' : row.status;
      const done = await tx.alert.updateMany({ where: { id: row.id, version: row.version }, data: { assignedToId: assignee.id, status, version: row.version + 1 } });
      if (!done.count) throw new AppError('VERSION_CONFLICT', 'The alert changed meanwhile. Reload and try again');
      const note = input.note ? `Assigned to ${assignee.name} — ${input.note}` : `Assigned to ${assignee.name}`;
      await tx.alertEvent.create({ data: { alertId: row.id, action: 'assigned', actorId: auth.userId, status, note } });
      await writeAudit(tx, { action: 'update', resource: 'alert', resourceId: row.id, resourceLabel: label(row), performedById: auth.userId, changes: { assignedTo: { from: row.assignedToId, to: assignee.id }, status: { from: row.status, to: status }, ...(input.note ? { note: input.note } : {}) } }, meta);
      await alertStatusChanged(tx, factsOf(row), status, assignee.id);
      const canOpen = assignee.id === row.reportedById || !!(await tx.patient.findFirst({ where: { id: row.patientId, ...assignedTo(assignee.id) }, select: { id: true } }));
      await alertAssigned(tx, factsOf(row), assignee, { actorId: auth.userId, assigneeCanOpen: canOpen, note: input.note });
    });
  },

  /**
   * PUT /alerts/:id/status (admin): allowed moves only (MOVES), resolutionNotes (10+ characters) required for
   * resolved. alert_events row and audit row each time; alert:status-changed; concern_resolved to the reporter.
   */
  setStatus(auth: AuthContext, id: string, input: StatusInput, meta: RequestMeta): Promise<Alert> {
    return command(id, async (tx, row) => {
      if (!MOVES[row.status].includes(input.status)) {
        throw new AppError('CONFLICT', `An alert can't move from ${row.status} to ${input.status}`, { details: { from: row.status, to: input.status, allowed: MOVES[row.status] } });
      }
      if (input.status === 'assigned' && !row.assignedToId) throw new AppError('VALIDATION_ERROR', 'Choose who should handle this', { fieldErrors: { assignedTo: 'alert.assignee' } });
      const notes = input.resolutionNotes ?? null;
      if (input.status === 'resolved' && (!notes || notes.length < RESOLUTION_MIN)) {
        throw new AppError('VALIDATION_ERROR', 'Describe how this was resolved', { fieldErrors: { resolutionNotes: 'alert.resolutionRequired' } });
      }
      const at = new Date();
      const data: Prisma.AlertUpdateManyMutationInput = { status: input.status, version: row.version + 1 };
      if (input.status === 'resolved') Object.assign(data, { resolutionNotes: notes, resolvedById: auth.userId, resolvedAt: at });
      else if (input.status === 'closed' && notes) data.resolutionNotes = notes;
      const done = await tx.alert.updateMany({ where: { id: row.id, status: row.status, version: row.version }, data });
      if (!done.count) throw new AppError('VERSION_CONFLICT', 'The alert changed meanwhile. Reload and try again');
      await tx.alertEvent.create({ data: { alertId: row.id, action: 'status_changed', actorId: auth.userId, status: input.status, note: input.status === 'resolved' || input.status === 'closed' ? notes : null } });
      await writeAudit(tx, { action: 'status_change', resource: 'alert', resourceId: row.id, resourceLabel: label(row), performedById: auth.userId, changes: { status: { from: row.status, to: input.status }, ...(notes ? { resolutionNotes: notes } : {}) } }, meta);
      await alertStatusChanged(tx, factsOf(row), input.status, row.assignedToId);
      if (input.status === 'resolved' && notes) await alertResolved(tx, factsOf(row), notes, auth.userId);
    });
  },

  /**
   * POST /alerts/emergency (staff, a patient assigned to them now): EM-YYMM-#### from the shared sequence,
   * photos (`emergency_photo` uploads by the reporter), alert:new to admins + the patient's staff room, and
   * emergency_reported to admins first, then the patient's doctor. The response lists who was notified, in order.
   */
  async emergency(auth: AuthContext, input: EmergencyInput, meta: RequestMeta): Promise<EmergencyReportResponse> {
    const db = getDb();
    const patientId = isUuid(input.patientId) ? input.patientId.toLowerCase() : null;
    const patient = patientId ? await db.patient.findFirst({ where: { id: patientId, ...assignedTo(auth.userId) }, select: { id: true, name: true } }) : null;
    if (!patient) throw notFound('Patient not found');
    let visitId: string | null = null;
    if (input.visitId) {
      const visit = isUuid(input.visitId) ? await db.visit.findFirst({ where: { id: input.visitId.toLowerCase(), patientId: patient.id, caretakerId: auth.userId }, select: { id: true } }) : null;
      if (!visit) throw new AppError('VALIDATION_ERROR', 'The visit was not found', { fieldErrors: { visitId: 'VALIDATION_ERROR' } });
      visitId = visit.id;
    }
    const result = await db.$transaction(async (tx) => {
      const photos: string[] = [];
      for (const fileId of input.photoIds) {
        const f = await uploadClaims.require(tx, fileId, { ownerId: auth.userId, contexts: ['emergency_photo'], field: 'photoIds', errorKey: 'emergency.photoMissing' });
        photos.push(f.id);
      }
      if (photos.length) await uploadClaims.attach(tx, photos, auth.userId);
      const reporter = await tx.user.findUniqueOrThrow({ where: { id: auth.userId }, select: { id: true, name: true, role: true } });
      const reference = await nextAlertReference(tx, 'EM');
      const alert = await tx.alert.create({
        data: {
          reference,
          source: 'emergency',
          patientId: patient.id,
          visitId,
          severity: input.severity,
          title: EMERGENCY_TITLE,
          description: input.description,
          reportedById: auth.userId,
          photos: { create: photos.map((uploadId) => ({ uploadId })) },
        },
        select: { id: true, createdAt: true },
      });
      await tx.alertEvent.create({ data: { alertId: alert.id, action: 'reported', actorId: auth.userId, status: 'open' } });
      // alerts has no location columns: the reported position is kept in the audit row only.
      await writeAudit(tx, { action: 'create', resource: 'alert', resourceId: alert.id, resourceLabel: `${reference} · ${patient.name}`, performedById: auth.userId, changes: { source: 'emergency', severity: input.severity, photos: photos.length, ...(visitId ? { visitId } : {}), ...(input.location ? { location: { lat: input.location.lat, lng: input.location.lng } } : {}) } }, meta);
      const facts: AlertFacts = { id: alert.id, reference, source: 'emergency', patientId: patient.id, patientName: patient.name, severity: input.severity, title: EMERGENCY_TITLE, reportedById: auth.userId };
      const admins: Person[] = (await recipients.admins(tx)).map((a) => ({ id: a.id, name: a.name, role: a.role }));
      const notified = await emergencyReported(tx, facts, reporter, input.description, admins, await recipients.doctor(tx, patient.id));
      return { alertId: alert.id, reference, createdAt: alert.createdAt.toISOString(), notified: notified.map((p) => ({ _id: p.id, name: p.name, role: p.role })) };
    });
    requestOutboxPublish();
    return result;
  },
};

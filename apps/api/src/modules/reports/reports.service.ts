import { z } from 'zod';
import { REPORT_TYPES, type FamilyReport, type ReportResult, type ReportType, type TaskCategory } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, notFound } from '../../common/errors';
import { isUuid } from '../../common/schemas';
import { IST_OFFSET_MS, istDate, isoDay } from '../../common/utils/ist';
import { settingsService } from '../settings/settings.service';
import { familyGate } from '../care-updates/care-updates.service';
import { visitStart } from '../visits/visit.serializer';
import { familyCanSee } from '../visits/visits.repository';
import commonEn from '@fc/localization/locales/en/common.json' with { type: 'json' };

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
export const MAX_RANGE_DAYS = 366;
const DEFAULT_RANGE_DAYS = 30;
const ACTIVE_ALERT = ['open', 'assigned', 'in_progress'];

/* ───────────── Query ───────────── */

/** admin-web sends `/reports/patient-summary`; REPORT_TYPES use underscores. Both are accepted. */
export function reportTypeOf(raw: unknown): ReportType {
  const t = String(raw ?? '').replace(/-/g, '_');
  if (!(REPORT_TYPES as readonly string[]).includes(t)) throw notFound('Unknown report');
  return t as ReportType;
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'range.invalid');
const optionalId = z.string().optional().transform((v) => (v && v !== 'all' ? v : undefined));
export const reportQuery = z.object({
  startDate: day.optional(),
  endDate: day.optional(),
  patientId: optionalId,
  caretakerId: optionalId,
  doctorId: optionalId,
  severity: z.string().optional(),
});
type ReportQueryInput = z.output<typeof reportQuery>;

export interface Range {
  start: Date; // DATE (IST day), inclusive
  end: Date; // DATE (IST day), inclusive
  from: Date; // instant: IST midnight of start
  to: Date; // instant: IST midnight after end
  label: { startDate: string; endDate: string };
}

/** Both days or neither (→ the last 30 days); end ≥ start; at most 366 days → else INVALID_DATE_RANGE. */
export function rangeOf(startDate: string | undefined, endDate: string | undefined, required = false): Range {
  if (required && (!startDate || !endDate)) throw new AppError('INVALID_DATE_RANGE', 'Choose a start and end date', { fieldErrors: { startDate: 'range.missing' } });
  const today = istDate();
  const end = endDate ? new Date(`${endDate}T00:00:00Z`) : today;
  const start = startDate ? new Date(`${startDate}T00:00:00Z`) : new Date(end.getTime() - (DEFAULT_RANGE_DAYS - 1) * DAY_MS);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start || (end.getTime() - start.getTime()) / DAY_MS + 1 > MAX_RANGE_DAYS) {
    throw new AppError('INVALID_DATE_RANGE', 'Reports can cover at most one year', { details: { maxDays: MAX_RANGE_DAYS } });
  }
  return { start, end, from: new Date(start.getTime() - IST_OFFSET_MS), to: new Date(end.getTime() + DAY_MS - IST_OFFSET_MS), label: { startDate: isoDay(start), endDate: isoDay(end) } };
}

const idOrNone = (v: string | undefined) => (v === undefined ? undefined : isUuid(v) ? v.toLowerCase() : '00000000-0000-0000-0000-000000000000');
const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);
const hours = (ms: number) => Math.round((ms / HOUR_MS) * 10) / 10;
const duration = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return `${Math.floor(m / 60)} h ${m % 60} m`;
};
const mondayKey = (d: Date) => isoDay(new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY_MS));

/** Weekly visits for the report chart: a = completed, b = all (not cancelled), keyed by the IST Monday. */
function weekly(visits: Array<{ date: Date; status: string }>) {
  const map = new Map<string, { a: number; b: number }>();
  for (const v of visits) {
    const k = mondayKey(v.date);
    const cur = map.get(k) ?? { a: 0, b: 0 };
    cur.b += 1;
    if (v.status === 'completed') cur.a += 1;
    map.set(k, cur);
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([label, x]) => ({ label, ...x }));
}

/* ───────────── Admin reports (columns as admin-web's mock) ───────────── */

type Builder = (q: ReportQueryInput, r: Range) => Promise<Omit<ReportResult, 'type' | 'generatedAt'>>;

const builders: Record<ReportType, Builder> = {
  async patient_summary(q, r) {
    const db = getDb();
    const patientId = idOrNone(q.patientId);
    const patients = await db.patient.findMany({
      where: { status: 'active', ...(patientId ? { id: patientId } : {}) },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: 500,
      select: { id: true, name: true, carePlans: { where: { status: 'active' }, take: 1, select: { name: true } } },
    });
    const ids = patients.map((p) => p.id);
    const [visits, updates] = await Promise.all([
      db.visit.findMany({ where: { patientId: { in: ids }, date: { gte: r.start, lte: r.end }, status: { not: 'cancelled' } }, select: { patientId: true, date: true, status: true } }),
      // Visit reports only: a task sent on its own is also in its visit report, as done (ADR 0017), so it is not counted twice.
      db.careUpdate.findMany({ where: { patientId: { in: ids }, status: 'approved', kind: 'visit', visitDate: { gte: r.start, lte: r.end } }, select: { patientId: true, tasks: { select: { done: true } } } }),
    ]);
    const rows = patients.map((p) => {
      const vs = visits.filter((v) => v.patientId === p.id);
      const us = updates.filter((u) => u.patientId === p.id);
      const tasks = us.flatMap((u) => u.tasks);
      return {
        patient: p.name,
        plan: p.carePlans[0]?.name ?? '—',
        visits: vs.length,
        completed: vs.filter((v) => v.status === 'completed').length,
        missed: vs.filter((v) => v.status === 'missed').length,
        updates: us.length,
        taskRate: pct(tasks.filter((t) => t.done).length, tasks.length),
      };
    });
    const allTasks = updates.flatMap((u) => u.tasks);
    return {
      summary: [
        { key: 'patients', value: rows.length },
        { key: 'visits', value: visits.length },
        { key: 'completed', value: visits.filter((v) => v.status === 'completed').length },
        { key: 'taskRate', value: pct(allTasks.filter((t) => t.done).length, allTasks.length), unit: '%' },
      ],
      columns: [
        { key: 'patient', label: 'Patient' },
        { key: 'plan', label: 'Care plan' },
        { key: 'visits', label: 'Visits', align: 'right', kind: 'number' },
        { key: 'completed', label: 'Completed', align: 'right', kind: 'number' },
        { key: 'missed', label: 'Missed', align: 'right', kind: 'number' },
        { key: 'updates', label: 'Approved updates', align: 'right', kind: 'number' },
        { key: 'taskRate', label: 'Task completion', align: 'right', kind: 'percent' },
      ],
      rows,
      chart: weekly(visits),
    };
  },

  async caretaker_activity(q, r) {
    const db = getDb();
    const staffId = idOrNone(q.caretakerId);
    const { missedVisitGraceMinutes } = await settingsService.system();
    const [visits, updates] = await Promise.all([
      db.visit.findMany({
        where: { date: { gte: r.start, lte: r.end }, status: { not: 'cancelled' }, caretaker: { role: { in: ['caretaker', 'nurse'] } }, ...(staffId ? { caretakerId: staffId } : {}) },
        select: { caretakerId: true, patientId: true, date: true, startTime: true, status: true, checkInAt: true, caretaker: { select: { name: true, role: true } } },
      }),
      db.careUpdate.findMany({
        // Visit reports (one per visit); task updates sent on their own are not submissions here (ADR 0017).
        where: { visitDate: { gte: r.start, lte: r.end }, kind: 'visit', ...(staffId ? { caretakerId: staffId } : {}) },
        select: { caretakerId: true, status: true, submittedAt: true, reviewedAt: true },
      }),
    ]);
    const staff = new Map(visits.map((v) => [v.caretakerId, v.caretaker]));
    const rows = [...staff.entries()]
      .map(([id, s]) => {
        const vs = visits.filter((v) => v.caretakerId === id);
        const us = updates.filter((u) => u.caretakerId === id);
        const decided = us.filter((u) => u.status === 'approved' || u.status === 'rejected');
        const checkedIn = vs.filter((v) => v.checkInAt);
        const onTime = checkedIn.filter((v) => (v.checkInAt as Date).getTime() <= visitStart(v).getTime() + missedVisitGraceMinutes * 60_000);
        return {
          staff: s.name,
          role: s.role,
          visits: vs.filter((v) => v.status === 'completed').length,
          patients: new Set(vs.map((v) => v.patientId)).size,
          submissions: us.length,
          approvalRate: pct(decided.filter((u) => u.status === 'approved').length, decided.length),
          onTime: pct(onTime.length, checkedIn.length),
        };
      })
      .sort((a, b) => a.staff.localeCompare(b.staff));
    const decidedAll = updates.filter((u) => u.reviewedAt && (u.status === 'approved' || u.status === 'rejected'));
    const avgReview = decidedAll.length ? decidedAll.reduce((s, u) => s + ((u.reviewedAt as Date).getTime() - u.submittedAt.getTime()), 0) / decidedAll.length : 0;
    return {
      summary: [
        { key: 'visits', value: rows.reduce((s, x) => s + x.visits, 0) },
        { key: 'staff', value: rows.length },
        { key: 'approvalRate', value: pct(decidedAll.filter((u) => u.status === 'approved').length, decidedAll.length), unit: '%' },
        { key: 'avgReview', value: duration(avgReview) },
      ],
      columns: [
        { key: 'staff', label: 'Staff' },
        { key: 'role', label: 'Role', kind: 'status' },
        { key: 'visits', label: 'Visits done', align: 'right', kind: 'number' },
        { key: 'patients', label: 'Patients served', align: 'right', kind: 'number' },
        { key: 'submissions', label: 'Submissions', align: 'right', kind: 'number' },
        { key: 'approvalRate', label: 'Approval rate', align: 'right', kind: 'percent' },
        { key: 'onTime', label: 'On-time check-in', align: 'right', kind: 'percent' },
      ],
      rows,
      chart: weekly(visits),
    };
  },

  async attendance(q, r) {
    const db = getDb();
    const staffId = idOrNone(q.caretakerId);
    const visits = await db.visit.findMany({
      where: { date: { gte: r.start, lte: r.end }, caretaker: { role: { in: ['caretaker', 'nurse'] } }, ...(staffId ? { caretakerId: staffId } : {}) },
      select: { caretakerId: true, date: true, status: true, caretaker: { select: { name: true, role: true } } },
    });
    const staff = new Map(visits.map((v) => [v.caretakerId, v.caretaker]));
    const rows = [...staff.entries()]
      .map(([id, s]) => {
        const vs = visits.filter((v) => v.caretakerId === id);
        const scheduled = vs.filter((v) => v.status !== 'cancelled');
        const completed = vs.filter((v) => v.status === 'completed').length;
        return { staff: s.name, role: s.role, scheduled: scheduled.length, completed, missed: vs.filter((v) => v.status === 'missed').length, cancelled: vs.filter((v) => v.status === 'cancelled').length, attendance: pct(completed, scheduled.length) };
      })
      .sort((a, b) => a.staff.localeCompare(b.staff));
    const scheduled = rows.reduce((s, x) => s + x.scheduled, 0);
    const completed = rows.reduce((s, x) => s + x.completed, 0);
    return {
      summary: [
        { key: 'scheduled', value: scheduled },
        { key: 'completed', value: completed },
        { key: 'missed', value: rows.reduce((s, x) => s + x.missed, 0) },
        { key: 'attendance', value: pct(completed, scheduled), unit: '%' },
      ],
      columns: [
        { key: 'staff', label: 'Staff' },
        { key: 'role', label: 'Role', kind: 'status' },
        { key: 'scheduled', label: 'Scheduled', align: 'right', kind: 'number' },
        { key: 'completed', label: 'Completed', align: 'right', kind: 'number' },
        { key: 'missed', label: 'Missed', align: 'right', kind: 'number' },
        { key: 'cancelled', label: 'Cancelled', align: 'right', kind: 'number' },
        { key: 'attendance', label: 'Attendance', align: 'right', kind: 'percent' },
      ],
      rows,
      chart: weekly(visits.filter((v) => v.status !== 'cancelled')),
    };
  },

  /** What is waiting now (the date range does not apply: a queue has no history), as admin-web's mock. */
  async pending_approvals(q) {
    const db = getDb();
    const patientId = idOrNone(q.patientId);
    const { approvalSlaHours } = await settingsService.system();
    const [pending, decided] = await Promise.all([
      db.careUpdate.findMany({
        where: { status: 'pending_approval', ...(patientId ? { patientId } : {}) },
        orderBy: { submittedAt: 'asc' },
        take: 1000,
        select: { submittedAt: true, version: true, patient: { select: { name: true } }, caretaker: { select: { name: true } }, concerns: { take: 1, select: { severity: true } } },
      }),
      db.careUpdate.findMany({ where: { reviewedAt: { gte: new Date(Date.now() - 30 * DAY_MS) }, status: { in: ['approved', 'rejected'] } }, select: { submittedAt: true, reviewedAt: true } }),
    ]);
    const now = Date.now();
    const rows = pending.map((c) => ({ patient: c.patient.name, staff: c.caretaker.name, submitted: c.submittedAt.toISOString(), waitingHours: hours(now - c.submittedAt.getTime()), version: c.version, concern: c.concerns[0]?.severity ?? '—' }));
    const avg = decided.length ? decided.reduce((s, u) => s + ((u.reviewedAt as Date).getTime() - u.submittedAt.getTime()), 0) / decided.length : 0;
    return {
      summary: [
        { key: 'pending', value: rows.length },
        { key: 'oldest', value: Math.max(0, ...rows.map((x) => x.waitingHours)), unit: 'h' },
        { key: 'avgReview', value: duration(avg) },
        { key: 'slaBreaches', value: rows.filter((x) => x.waitingHours > approvalSlaHours).length },
      ],
      columns: [
        { key: 'patient', label: 'Patient' },
        { key: 'staff', label: 'Submitted by' },
        { key: 'submitted', label: 'Submitted', kind: 'date' },
        { key: 'waitingHours', label: 'Waiting (h)', align: 'right', kind: 'number' },
        { key: 'version', label: 'Version', align: 'right', kind: 'number' },
        { key: 'concern', label: 'Concern', kind: 'status' },
      ],
      rows,
    };
  },

  /** Doctor visit records (the mock reused prescriptions; the real report lists the visits themselves). */
  async doctor_visits(q, r) {
    const db = getDb();
    const patientId = idOrNone(q.patientId);
    const doctorId = idOrNone(q.doctorId);
    const visits = await db.doctorVisitRecord.findMany({
      where: { visitAt: { gte: r.from, lt: r.to }, ...(patientId ? { patientId } : {}), ...(doctorId ? { doctorId } : {}) },
      orderBy: [{ visitAt: 'desc' }, { id: 'desc' }],
      take: 2000,
      select: { visitAt: true, reason: true, followUpDate: true, patient: { select: { id: true, name: true } }, doctor: { select: { id: true, name: true } }, _count: { select: { attachments: true } } },
    });
    const rows = visits.map((v) => ({ date: v.visitAt.toISOString(), patient: v.patient.name, doctor: v.doctor.name, reason: v.reason, followUp: v.followUpDate ? isoDay(v.followUpDate) : '—', attachments: v._count.attachments }));
    return {
      summary: [
        { key: 'visits', value: rows.length },
        { key: 'doctors', value: new Set(visits.map((v) => v.doctor.id)).size },
        { key: 'patients', value: new Set(visits.map((v) => v.patient.id)).size },
        { key: 'followUps', value: visits.filter((v) => v.followUpDate).length },
      ],
      columns: [
        { key: 'date', label: 'Visited', kind: 'date' },
        { key: 'patient', label: 'Patient' },
        { key: 'doctor', label: 'Doctor' },
        { key: 'reason', label: 'Reason' },
        { key: 'followUp', label: 'Follow-up' },
        { key: 'attachments', label: 'Attachments', align: 'right', kind: 'number' },
      ],
      rows,
    };
  },

  async prescription_history(q, r) {
    const db = getDb();
    const patientId = idOrNone(q.patientId);
    const doctorId = idOrNone(q.doctorId);
    const list = await db.prescription.findMany({
      where: { prescribedOn: { gte: r.start, lte: r.end }, ...(patientId ? { patientId } : {}), ...(doctorId ? { doctorId } : {}) },
      orderBy: [{ prescribedOn: 'desc' }, { id: 'desc' }],
      take: 2000,
      select: { prescribedOn: true, diagnosis: true, medicines: true, status: true, patient: { select: { name: true } }, doctor: { select: { name: true } } },
    });
    const rows = list.map((p) => ({ date: isoDay(p.prescribedOn), patient: p.patient.name, doctor: p.doctor.name, diagnosis: p.diagnosis ?? '—', medicines: Array.isArray(p.medicines) ? p.medicines.length : 0, status: p.status }));
    const count = (s: string) => rows.filter((x) => x.status === s).length;
    return {
      summary: [
        { key: 'prescriptions', value: rows.length },
        { key: 'approved', value: count('approved') },
        { key: 'pending', value: count('pending') },
        { key: 'rejected', value: count('rejected') },
      ],
      columns: [
        { key: 'date', label: 'Date', kind: 'date' },
        { key: 'patient', label: 'Patient' },
        { key: 'doctor', label: 'Doctor' },
        { key: 'diagnosis', label: 'Diagnosis' },
        { key: 'medicines', label: 'Medicines', align: 'right', kind: 'number' },
        { key: 'status', label: 'Status', kind: 'status' },
      ],
      rows,
    };
  },

  async incidents(q, r) {
    const db = getDb();
    const patientId = idOrNone(q.patientId);
    const severities = (q.severity ?? '').split(',').map((s) => s.trim()).filter((s) => ['low', 'medium', 'high', 'critical'].includes(s)) as Array<'low' | 'medium' | 'high' | 'critical'>;
    const list = await db.alert.findMany({
      where: { createdAt: { gte: r.from, lt: r.to }, ...(patientId ? { patientId } : {}), ...(severities.length ? { severity: { in: severities } } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 2000,
      select: { createdAt: true, resolvedAt: true, severity: true, title: true, status: true, patient: { select: { name: true } }, reportedBy: { select: { name: true } } },
    });
    const rows = list.map((a) => ({ date: a.createdAt.toISOString(), patient: a.patient.name, severity: a.severity, title: a.title, reporter: a.reportedBy.name, status: a.status, resolutionHours: a.resolvedAt ? hours(a.resolvedAt.getTime() - a.createdAt.getTime()) : null }));
    const resolved = list.filter((a) => a.resolvedAt);
    const avg = resolved.length ? resolved.reduce((s, a) => s + ((a.resolvedAt as Date).getTime() - a.createdAt.getTime()), 0) / resolved.length : 0;
    return {
      summary: [
        { key: 'incidents', value: rows.length },
        { key: 'open', value: rows.filter((x) => ACTIVE_ALERT.includes(x.status)).length },
        { key: 'critical', value: rows.filter((x) => x.severity === 'critical').length },
        { key: 'avgResolution', value: duration(avg) },
      ],
      columns: [
        { key: 'date', label: 'Reported', kind: 'date' },
        { key: 'patient', label: 'Patient' },
        { key: 'severity', label: 'Severity', kind: 'status' },
        { key: 'title', label: 'Concern' },
        { key: 'reporter', label: 'Reported by' },
        { key: 'status', label: 'Status', kind: 'status' },
        { key: 'resolutionHours', label: 'Resolved in (h)', align: 'right', kind: 'number' },
      ],
      rows,
    };
  },
};

/* ───────────── Family patient summary (approval gate) ───────────── */

const familyUpdateSelect = {
  visitDate: true,
  notes: true,
  temperatureF: true,
  bpSystolic: true,
  bpDiastolic: true,
  pulse: true,
  spo2: true,
  caretaker: { select: { name: true } },
  tasks: { where: { done: true }, select: { category: true, done: true } },
  concerns: { take: 1, select: { severity: true } },
} satisfies Prisma.CareUpdateSelect;

/** Linked patient only (else 404). Approved care updates and prescriptions only; past visits only. */
async function familyReport(auth: AuthContext, patientIdRaw: string | undefined, r: Range): Promise<FamilyReport> {
  const db = getDb();
  if (patientIdRaw !== undefined && !isUuid(patientIdRaw)) throw notFound();
  const patient = await db.patient.findFirst({ where: { ...(patientIdRaw ? { id: patientIdRaw.toLowerCase() } : {}), ...familyCanSee(auth.userId) }, select: { id: true, name: true, patientCode: true } });
  if (!patient) throw notFound('Patient not found');
  const today = istDate();
  const [visits, updates, prescriptionsIssued] = await Promise.all([
    db.visit.findMany({ where: { patientId: patient.id, patient: familyCanSee(auth.userId), date: { gte: r.start, lte: r.end < today ? r.end : today } }, select: { date: true, startTime: true, status: true } }),
    db.careUpdate.findMany({
      // Visit reports: a task update has no vitals and its task is already in the visit report (ADR 0017).
      where: { AND: [{ patientId: patient.id, kind: 'visit', visitDate: { gte: r.start, lte: r.end } }, familyGate(auth.userId)] },
      orderBy: [{ visitDate: 'asc' }, { submittedAt: 'asc' }],
      select: { ...familyUpdateSelect, status: true },
    }),
    db.prescription.count({ where: { patientId: patient.id, status: 'approved', prescribedOn: { gte: r.start, lte: r.end }, patient: familyCanSee(auth.userId) } }),
  ]);
  // Check-in opens before the start time, so a visit can be completed before it was due; it still counts.
  const past = visits.filter((v) => v.status === 'completed' || visitStart(v).getTime() < Date.now());
  const approved = updates.filter((u) => u.status === 'approved');
  return {
    reportType: 'patient_summary',
    patient: { _id: patient.id, name: patient.name },
    dateRange: r.label,
    generatedAt: new Date().toISOString(),
    summary: {
      totalVisits: past.length,
      completedVisits: past.filter((v) => v.status === 'completed').length,
      missedVisits: past.filter((v) => v.status === 'missed').length,
      cancelledVisits: past.filter((v) => v.status === 'cancelled').length,
      totalCareUpdates: approved.length,
      concernsRaised: approved.filter((u) => u.concerns.length > 0).length,
      prescriptionsIssued,
    },
    records: approved.map((u) => {
      const vitals = {
        ...(u.temperatureF !== null ? { temperature: u.temperatureF.toNumber() } : {}),
        ...(u.bpSystolic !== null && u.bpDiastolic !== null ? { bloodPressure: `${u.bpSystolic}/${u.bpDiastolic}` } : {}),
        ...(u.pulse !== null ? { pulse: u.pulse } : {}),
        ...(u.spo2 !== null ? { spO2: u.spo2 } : {}),
      };
      return {
        date: isoDay(u.visitDate),
        caretaker: u.caretaker.name,
        tasksCompleted: [...new Set(u.tasks.filter((t) => t.done).map((t) => t.category as TaskCategory))],
        notesSummary: u.notes.length > 200 ? `${u.notes.slice(0, 197)}…` : u.notes,
        vitals: Object.keys(vitals).length ? vitals : null,
      };
    }),
  };
}

/* ───────────── CSV ───────────── */

/** English label of a task category for CSV files (the JSON keeps the TaskCategory key, which the apps translate). */
export const taskLabel = (c: TaskCategory): string => (commonEn.categories as Record<string, string>)[c] ?? c;

/** Every cell quoted; a cell starting with = + - @ (or tab / CR) gets a leading ' so spreadsheets don't run it. */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}
export const toCsv = (rows: unknown[][]) => `\uFEFF${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'report';

export interface CsvFile {
  fileName: string;
  body: string;
}

/* ───────────── Service ───────────── */

export const reportsService = {
  async admin(type: ReportType, q: ReportQueryInput): Promise<ReportResult> {
    const r = rangeOf(q.startDate, q.endDate);
    return { type, generatedAt: new Date().toISOString(), ...(await builders[type](q, r)) };
  },

  async family(auth: AuthContext, q: ReportQueryInput & { type?: string }): Promise<FamilyReport> {
    if ((q.type ?? 'patient_summary') !== 'patient_summary') throw notFound('Unknown report');
    return familyReport(auth, q.patientId, rangeOf(q.startDate, q.endDate, true));
  },

  /** CSV of a report. Admin: any type. Family: patient_summary for the linked patient only. Every export is audited. */
  async export(auth: AuthContext, typeRaw: unknown, q: ReportQueryInput, meta: RequestMeta): Promise<CsvFile> {
    const type = reportTypeOf(typeRaw);
    let file: CsvFile;
    let label: string;
    let patientId: string | null = null;
    if (auth.role === 'family') {
      if (type !== 'patient_summary') throw notFound('Unknown report');
      const report = await familyReport(auth, q.patientId, rangeOf(q.startDate, q.endDate, true));
      patientId = report.patient._id;
      label = `${report.patient.name} · ${report.dateRange.startDate} – ${report.dateRange.endDate}`;
      const header = ['Date', 'Caretaker', 'Tasks completed', 'Notes', 'Temperature (°F)', 'Blood pressure', 'Pulse', 'SpO2'];
      const rows = report.records.map((x) => [x.date, x.caretaker, x.tasksCompleted.map(taskLabel).join(' | '), x.notesSummary, x.vitals?.temperature ?? '', x.vitals?.bloodPressure ?? '', x.vitals?.pulse ?? '', x.vitals?.spO2 ?? '']);
      file = { fileName: `${slug(report.patient.name)}_care_report_${report.dateRange.startDate}_${report.dateRange.endDate}.csv`, body: toCsv([header, ...rows]) };
    } else {
      const r = rangeOf(q.startDate, q.endDate);
      const report = { type, ...(await builders[type](q, r)) };
      label = `${type} · ${r.label.startDate} – ${r.label.endDate}`;
      file = { fileName: `${type}_${r.label.startDate}_${r.label.endDate}.csv`, body: toCsv([report.columns.map((c) => c.label), ...report.rows.map((row) => report.columns.map((c) => row[c.key] ?? ''))]) };
    }
    await getDb().$transaction((tx) =>
      writeAudit(tx, { action: 'export', resource: 'report', resourceId: type, resourceLabel: label.slice(0, 200), performedById: auth.userId, changes: { format: 'csv', type, role: auth.role, filters: { ...q }, ...(patientId ? { patientId } : {}) } }, meta),
    );
    return file;
  },
};

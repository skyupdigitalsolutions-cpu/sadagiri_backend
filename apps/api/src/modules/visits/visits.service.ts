import type { Pagination, StaffVisit, StaffVisitDetail, Visit, VisitCalendarDay, VisitConflict } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { AuthContext } from '../../common/context';
import { AppError, notFound } from '../../common/errors';
import { pagination } from '../../common/http';
import { isUuid } from '../../common/schemas';
import { dayOf, istDate, istInstant, istParts, isoDay, timeOf } from '../../common/utils/ist';
import type { Prisma } from '../../generated/prisma/client';
import { toStaffPatientSummary } from '../patients/patients.serializer';
import { toFamilyVisit, toStaffVisit, toVisit, visitClock, type VisitClock } from './visit.serializer';
import { tasksForVisit } from './visit-tasks';
import { delayedWhere, visitsRepository as repo } from './visits.repository';
import type { AdminVisitQuery, FamilyVisitFilters, StaffVisitFilters } from './visits.schemas';

const DAY_MS = 86_400_000;
/** Admin range defaults (one week either side) and the longest range one request may load. */
const DEFAULT_SPAN_DAYS = 7;
const MAX_SPAN_DAYS = 93;

const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);
/** The IST date and time of (now − grace): a scheduled visit that started before it is delayed. */
const delayCutoff = (clock: VisitClock) => istParts(new Date(clock.now - clock.graceMs));

function range(from: string | undefined, to: string | undefined, today: Date): { from: Date; to: Date } {
  const f = from ? dayOf(from) : addDays(today, -DEFAULT_SPAN_DAYS);
  const t = to ? dayOf(to) : from ? addDays(f, DEFAULT_SPAN_DAYS * 2) : addDays(today, DEFAULT_SPAN_DAYS);
  if (t < f || (t.getTime() - f.getTime()) / DAY_MS > MAX_SPAN_DAYS) {
    throw new AppError('INVALID_DATE_RANGE', `Choose a range of at most ${MAX_SPAN_DAYS} days`, { details: { maxDays: MAX_SPAN_DAYS } });
  }
  return { from: f, to: t };
}

/** Family "upcoming": not finished yet (cancelled visits stay visible until their time passes). */
function upcomingWhere(today: Date, nowTime: Date): Prisma.VisitWhereInput {
  return { status: { in: ['scheduled', 'in_progress', 'cancelled'] }, OR: [{ date: { gt: today } }, { date: today, endTime: { gte: nowTime } }] };
}

/** The patient of a family request: their linked patient only; anything else is "not found". */
async function linkedPatient(auth: AuthContext, patientId: string): Promise<string> {
  if (!isUuid(patientId)) throw notFound();
  const p = await repo.linkedPatient(getDb(), patientId.toLowerCase(), auth.userId);
  if (!p) throw notFound();
  return p.id;
}

export const visitsService = {
  /** Admin calendar and lists: a date range, status (or "delayed"), staff member, patient/staff search. */
  async adminList(q: AdminVisitQuery): Promise<{ items: Visit[]; pagination: Pagination }> {
    const clock = await visitClock();
    const r = range(q.from, q.to, istDate(new Date(clock.now)));
    const where: Prisma.VisitWhereInput = {
      AND: [
        { date: { gte: r.from, lte: r.to } },
        ...(q.caretakerId ? [{ caretakerId: q.caretakerId }] : []),
        ...(q.status === 'delayed' ? [delayedWhere(delayCutoff(clock))] : q.status ? [{ status: q.status }] : []),
        ...(q.search
          ? [{ OR: [{ patient: { name: { contains: q.search, mode: 'insensitive' as const } } }, { caretaker: { name: { contains: q.search, mode: 'insensitive' as const } } }] }]
          : []),
      ],
    };
    const { rows, total } = await repo.adminList(getDb(), where, q.page, q.limit);
    return { items: rows.map((v) => toVisit(v, clock)), pagination: pagination(q.page, q.limit, total) };
  },

  /** The caller's own visits: today, the next 7 days, or past (latest first). */
  async staffList(auth: AuthContext, q: StaffVisitFilters): Promise<{ items: StaffVisit[]; pagination: Pagination }> {
    const db = getDb();
    const today = istDate();
    const nowTime = istParts(new Date()).time;
    const scope: Prisma.VisitWhereInput =
      q.scope === 'today'
        ? { date: today }
        : q.scope === 'week'
          ? { date: { gte: today, lt: addDays(today, 7) } }
          : { OR: [{ date: { lt: today } }, { date: today, status: { in: ['completed', 'cancelled', 'missed'] }, endTime: { lt: nowTime } }] };
    const where: Prisma.VisitWhereInput = {
      AND: [
        { caretakerId: auth.userId },
        scope,
        ...(q.status ? [{ status: q.status }] : []),
        ...(q.q ? [{ patient: { name: { contains: q.q, mode: 'insensitive' as const } } }] : []),
      ],
    };
    const { rows, total } = await repo.staffList(db, where, q.scope === 'past' ? 'desc' : 'asc', q.page, q.limit);
    const items = await Promise.all(
      rows.map(async (v) => (v.status === 'in_progress' ? toStaffVisit(v, (await tasksForVisit(db, v)).tasks.length) : toStaffVisit(v))),
    );
    return { items, pagination: pagination(q.page, q.limit, total) };
  },

  /** Family: their linked patient only, never internal notes or check-in locations. */
  async familyList(auth: AuthContext, q: FamilyVisitFilters): Promise<{ items: Visit[]; pagination: Pagination }> {
    const patientId = await linkedPatient(auth, q.patientId);
    const clock = await visitClock();
    const today = istDate(new Date(clock.now));
    const nowTime = istParts(new Date(clock.now)).time;
    let where: Prisma.VisitWhereInput;
    let dir: 'asc' | 'desc';
    if (q.from || q.to) {
      const r = range(q.from, q.to, today);
      where = { patientId, date: { gte: r.from, lte: r.to } };
      dir = 'asc';
    } else if (q.scope === 'past') {
      where = { patientId, NOT: upcomingWhere(today, nowTime) };
      dir = 'desc';
    } else {
      where = { patientId, ...upcomingWhere(today, nowTime) };
      dir = 'asc';
    }
    if (q.sort) dir = q.sort === 'date:asc' ? 'asc' : 'desc';
    const { rows, total } = await repo.familyList(getDb(), where, dir, q.page, q.limit);
    return { items: rows.map((v) => toFamilyVisit(v, clock)), pagination: pagination(q.page, q.limit, total) };
  },

  /** Month view for the family: visits per IST day and the statuses on that day. */
  async calendar(auth: AuthContext, q: { patientId: string; month: number; year: number }): Promise<VisitCalendarDay[]> {
    const patientId = await linkedPatient(auth, q.patientId);
    const from = new Date(Date.UTC(q.year, q.month - 1, 1));
    const to = new Date(Date.UTC(q.year, q.month, 1));
    const days = new Map<string, VisitCalendarDay>();
    for (const v of await repo.monthOf(getDb(), patientId, from, to)) {
      const key = isoDay(v.date);
      const day = days.get(key) ?? { date: key, count: 0, statuses: [] };
      day.count += 1;
      if (!day.statuses.includes(v.status)) day.statuses.push(v.status);
      days.set(key, day);
    }
    return [...days.values()];
  },

  /** Would this slot clash with the staff member's scheduled or in-progress visits? */
  async checkOverlap(q: { caretakerId: string; date: string; startTime: string; endTime: string }): Promise<VisitConflict> {
    const date = dayOf(q.date);
    const [clash] = await repo.clashes(getDb(), q.caretakerId, [date], timeOf(q.startTime), timeOf(q.endTime));
    if (!clash) return { conflict: false, visit: null };
    return {
      conflict: true,
      visit: { _id: clash.id, patient: clash.patient.name, start: istInstant(clash.date, clash.startTime).toISOString(), end: istInstant(clash.date, clash.endTime).toISOString() },
    };
  },

  /** Admin dashboard: visits in progress, and today's scheduled visits that are running late (delayed). */
  async live(): Promise<Visit[]> {
    const clock = await visitClock();
    const today = istDate(new Date(clock.now));
    const { rows } = await repo.adminList(
      getDb(),
      { OR: [{ status: 'in_progress' }, { AND: [delayedWhere(delayCutoff(clock)), { date: { gte: addDays(today, -1) } }] }] },
      1,
      500,
    );
    return rows.map((v) => toVisit(v, clock)).filter((v) => v.status === 'in_progress' || v.delayed);
  },

  /** The caller's own visit (404 otherwise) with the patient, the tasks for this visit and the doctor. */
  async detail(auth: AuthContext, id: string): Promise<StaffVisitDetail> {
    const db = getDb();
    const v = await repo.findOwn(db, id, auth.userId);
    if (!v) throw notFound();
    const [{ tasks, carePlan }, doctor, sent] = await Promise.all([tasksForVisit(db, v), repo.assignedDoctor(db, v.patientId), repo.taskUpdates(db, v.id)]);
    return {
      visit: toStaffVisit(v, tasks.length),
      patient: toStaffPatientSummary(v.patient),
      tasks,
      carePlan,
      assignedDoctor: doctor
        ? { _id: doctor.staff.id, name: doctor.staff.name, mobile: doctor.staff.mobile, ...(doctor.staff.specialisation ? { specialization: doctor.staff.specialisation } : {}) }
        : null,
      // Tasks already sent on their own (ADR 0017): the phone merges these into its draft.
      taskUpdates: sent.flatMap((u) =>
        u.planTaskId
          ? [{ taskId: u.planTaskId, careUpdateId: u.id, status: u.status, version: u.version, reason: u.status === 'rejected' ? u.rejectionReason : null, submittedAt: u.submittedAt.toISOString(), photos: u._count.photos, withdrawn: u.withdrawnAt !== null }]
          : [],
      ),
    };
  },
};


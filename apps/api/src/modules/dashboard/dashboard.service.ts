import { z } from 'zod';
import type { Activity, ActivityType, ApprovalChartPoint, DashboardStats, TaskCompletion, UserRole, VisitChartPoint } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { AuthContext } from '../../common/context';
import { IST_OFFSET_MS, istDate, istMonthBounds, isoDay } from '../../common/utils/ist';
import { kv } from '../../infra/kv';

const DAY_MS = 86_400_000;
const CACHE_SECONDS = 60;
const ACTIVE_ALERT = ['open', 'assigned', 'in_progress'] as const;
const CARE_ROLES = ['caretaker', 'nurse'] as const;

export const visitChartQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(7) });
export const approvalChartQuery = z.object({ weeks: z.coerce.number().int().min(1).max(26).default(4) });
export const activityQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(10) });

/** Shared numbers are cached for up to 60 s (Redis when configured, else this process). */
async function cached<T>(key: string, build: () => Promise<T>): Promise<T> {
  const store = kv();
  const hit = await store.get(`fc:dash:${key}`);
  if (hit) return JSON.parse(hit) as T;
  const value = await build();
  await store.set(`fc:dash:${key}`, JSON.stringify(value), CACHE_SECONDS);
  return value;
}

/** IST midnight of an IST calendar date, as an instant (for comparing with timestamptz columns). */
const istMidnight = (day: Date) => new Date(day.getTime() - IST_OFFSET_MS);
/** IST calendar day (YYYY-MM-DD) of an instant. */
const istDay = (at: Date) => isoDay(istDate(at));
/** The last `n` IST days, oldest first, as DATE values. */
function lastDays(n: number, today = istDate()): Date[] {
  return Array.from({ length: n }, (_, i) => new Date(today.getTime() - (n - 1 - i) * DAY_MS));
}
/** Monday of the IST week containing the DATE value. */
const mondayOf = (day: Date) => new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * DAY_MS);

function bucket(dates: Date[], days: Date[]): number[] {
  const counts = new Map(days.map((d) => [isoDay(d), 0]));
  for (const at of dates) {
    const k = istDay(at);
    if (counts.has(k)) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return days.map((d) => counts.get(isoDay(d)) ?? 0);
}
function cumulative(before: number, perDay: number[]): number[] {
  let run = before;
  return perDay.map((n) => (run += n));
}

type SharedStats = Omit<DashboardStats, 'unreadMessages'>;

export const dashboardService = {
  /**
   * Counters (ADR 0012): patients = active patients; care team = active caretakers and nurses (doctors are not
   * "caretakers", as in the mock); today = the IST day; open concerns = open + assigned + in progress (all
   * sources). Trends are 7 IST days, oldest first: cumulative totals for patients and care team, per-day counts
   * for the rest (approvals = updates submitted, alerts = raised, completed = visits completed, ongoing = check-ins).
   */
  async stats(auth: AuthContext): Promise<DashboardStats> {
    const shared = await cached<SharedStats>('stats', async () => {
      const db = getDb();
      const today = istDate();
      const days = lastDays(7, today);
      const windowStart = istMidnight(days[0] as Date);
      const [monthStart, monthEnd] = istMonthBounds().map(istMidnight) as [Date, Date];
      const [
        totalPatients,
        activeCaretakers,
        activeFamilyAccounts,
        todayScheduledVisits,
        todayCompletedVisits,
        ongoingVisits,
        pendingApprovals,
        openConcerns,
        newPatientsThisMonth,
        caretakersAwaitingApproval,
        oldestPending,
        criticalConcerns,
        familiesAwaitingApproval,
        prescriptionsPending,
        patientsBefore,
        staffBefore,
        recentPatients,
        recentStaff,
        recentSubmissions,
        recentAlerts,
        recentCompleted,
        recentCheckIns,
      ] = await Promise.all([
        db.patient.count({ where: { status: 'active' } }),
        db.user.count({ where: { role: { in: [...CARE_ROLES] }, accountStatus: 'active' } }),
        db.user.count({ where: { role: 'family', accountStatus: 'active' } }),
        db.visit.count({ where: { date: today, status: { not: 'cancelled' } } }),
        db.visit.count({ where: { date: today, status: 'completed' } }),
        db.visit.count({ where: { status: 'in_progress' } }),
        db.careUpdate.count({ where: { status: 'pending_approval' } }),
        db.alert.count({ where: { status: { in: [...ACTIVE_ALERT] } } }),
        db.patient.count({ where: { createdAt: { gte: monthStart, lt: monthEnd } } }),
        db.user.count({ where: { role: { in: [...CARE_ROLES, 'doctor'] }, accountStatus: 'pending_approval' } }),
        db.careUpdate.findFirst({ where: { status: 'pending_approval' }, orderBy: { submittedAt: 'asc' }, select: { submittedAt: true } }),
        db.alert.count({ where: { status: { in: [...ACTIVE_ALERT] }, severity: 'critical' } }),
        db.user.count({ where: { role: 'family', accountStatus: 'pending_approval' } }),
        db.prescription.count({ where: { status: 'pending' } }),
        db.patient.count({ where: { status: 'active', createdAt: { lt: windowStart } } }),
        db.user.count({ where: { role: { in: [...CARE_ROLES] }, accountStatus: 'active', createdAt: { lt: windowStart } } }),
        db.patient.findMany({ where: { status: 'active', createdAt: { gte: windowStart } }, select: { createdAt: true } }),
        db.user.findMany({ where: { role: { in: [...CARE_ROLES] }, accountStatus: 'active', createdAt: { gte: windowStart } }, select: { createdAt: true } }),
        db.careUpdate.findMany({ where: { submittedAt: { gte: windowStart } }, select: { submittedAt: true } }),
        db.alert.findMany({ where: { createdAt: { gte: windowStart } }, select: { createdAt: true } }),
        db.visit.findMany({ where: { status: 'completed', checkOutAt: { gte: windowStart } }, select: { checkOutAt: true } }),
        db.visit.findMany({ where: { checkInAt: { gte: windowStart } }, select: { checkInAt: true } }),
      ]);
      const dates = <T>(rows: T[], pick: (r: T) => Date | null) => rows.map(pick).filter((d): d is Date => d !== null);
      return {
        totalPatients,
        activeCaretakers,
        activeFamilyAccounts,
        todayScheduledVisits,
        todayCompletedVisits,
        ongoingVisits,
        pendingApprovals,
        openConcerns,
        newPatientsThisMonth,
        caretakersAwaitingApproval,
        oldestPendingApprovalMinutes: oldestPending ? Math.max(0, Math.round((Date.now() - oldestPending.submittedAt.getTime()) / 60_000)) : 0,
        criticalConcerns,
        familiesAwaitingApproval,
        prescriptionsPending,
        trends: {
          patients: cumulative(patientsBefore, bucket(dates(recentPatients, (r) => r.createdAt), days)),
          caretakers: cumulative(staffBefore, bucket(dates(recentStaff, (r) => r.createdAt), days)),
          approvals: bucket(dates(recentSubmissions, (r) => r.submittedAt), days),
          alerts: bucket(dates(recentAlerts, (r) => r.createdAt), days),
          completed: bucket(dates(recentCompleted, (r) => r.checkOutAt), days),
          ongoing: bucket(dates(recentCheckIns, (r) => r.checkInAt), days),
        },
      };
    });
    const unread = await getDb().conversationParticipant.aggregate({ where: { userId: auth.userId }, _sum: { unreadCount: true } });
    return { ...shared, unreadMessages: unread._sum.unreadCount ?? 0 };
  },

  /** Per IST day, oldest first: scheduled = every visit that day except cancelled; completed = completed. */
  visitChart(days: number): Promise<VisitChartPoint[]> {
    return cached(`visits:${days}`, async () => {
      const range = lastDays(days);
      const rows = await getDb().visit.groupBy({
        by: ['date', 'status'],
        where: { date: { gte: range[0] as Date, lte: range[range.length - 1] as Date }, status: { not: 'cancelled' } },
        _count: { _all: true },
      });
      return range.map((d) => {
        const day = rows.filter((r) => isoDay(r.date) === isoDay(d));
        return { date: isoDay(d), scheduled: day.reduce((s, r) => s + r._count._all, 0), completed: day.filter((r) => r.status === 'completed').reduce((s, r) => s + r._count._all, 0) };
      });
    });
  },

  /**
   * Per IST week (Monday), oldest first: approved / rejected = care-update decisions made that week;
   * pending = updates submitted that week that are still waiting.
   */
  approvalChart(weeks: number): Promise<ApprovalChartPoint[]> {
    return cached(`approvals:${weeks}`, async () => {
      const db = getDb();
      const thisMonday = mondayOf(istDate());
      const mondays = Array.from({ length: weeks }, (_, i) => new Date(thisMonday.getTime() - (weeks - 1 - i) * 7 * DAY_MS));
      const from = istMidnight(mondays[0] as Date);
      const [decisions, pending] = await Promise.all([
        db.approvalRecord.findMany({ where: { subjectType: 'care_update', decidedAt: { gte: from } }, select: { decision: true, decidedAt: true } }),
        db.careUpdate.findMany({ where: { status: 'pending_approval', submittedAt: { gte: from } }, select: { submittedAt: true } }),
      ]);
      const weekOf = (at: Date) => isoDay(mondayOf(istDate(at)));
      return mondays.map((m) => {
        const key = isoDay(m);
        return {
          week: key,
          approved: decisions.filter((d) => d.decision === 'approved' && weekOf(d.decidedAt) === key).length,
          rejected: decisions.filter((d) => d.decision === 'rejected' && weekOf(d.decidedAt) === key).length,
          pending: pending.filter((p) => weekOf(p.submittedAt) === key).length,
        };
      });
    });
  },

  /**
   * Today's (IST) care updates, every status: tasks done of tasks listed, and done tasks per category. Visit reports,
   * plus tasks sent on their own (not rejected) for visits without a live visit report yet: once the report is in,
   * it lists those tasks as done, so each task is counted once (ADR 0017).
   */
  taskCompletion(): Promise<TaskCompletion> {
    return cached('tasks', async () => {
      const db = getDb();
      const visitDate = istDate();
      const where = {
        careUpdate: {
          visitDate,
          OR: [
            { kind: 'visit' as const },
            { kind: 'task' as const, status: { not: 'rejected' as const }, visit: { careUpdates: { none: { kind: 'visit' as const, status: { not: 'rejected' as const } } } } },
          ],
        },
      };
      const [total, completed, byCat] = await Promise.all([
        db.careUpdateTask.count({ where }),
        db.careUpdateTask.count({ where: { ...where, done: true } }),
        db.careUpdateTask.groupBy({ by: ['category'], where: { ...where, done: true }, _count: { _all: true } }),
      ]);
      return { completed, total, byCategory: byCat.map((c) => ({ category: c.category, count: c._count._all })).sort((a, b) => b.count - a.count) };
    });
  },

  /** The latest events across the domain tables, newest first (ADR 0012 lists the sources). */
  recentActivity(limit: number): Promise<Activity[]> {
    return cached(`activity:${limit}`, async () => {
      const db = getDb();
      const actor = { select: { name: true, role: true } } as const;
      const patient = { select: { name: true } } as const;
      const take = limit;
      const [submitted, decisions, checkIns, completed, missed, alerts, registrations, prescriptions] = await Promise.all([
        db.careUpdate.findMany({ orderBy: { submittedAt: 'desc' }, take, select: { id: true, kind: true, submittedAt: true, version: true, caretaker: actor, patient } }),
        db.approvalRecord.findMany({ where: { subjectType: 'care_update' }, orderBy: { decidedAt: 'desc' }, take, select: { id: true, subjectId: true, decision: true, decidedAt: true, decidedBy: actor } }),
        db.visit.findMany({ where: { checkInAt: { not: null } }, orderBy: { checkInAt: 'desc' }, take, select: { id: true, checkInAt: true, caretaker: actor, patient } }),
        db.visit.findMany({ where: { status: 'completed', checkOutAt: { not: null } }, orderBy: { checkOutAt: 'desc' }, take, select: { id: true, checkOutAt: true, caretaker: actor, patient } }),
        db.visit.findMany({ where: { status: 'missed' }, orderBy: { updatedAt: 'desc' }, take, select: { id: true, updatedAt: true, caretaker: actor, patient } }),
        db.alert.findMany({ orderBy: { createdAt: 'desc' }, take, select: { id: true, title: true, createdAt: true, reportedBy: actor, patient } }),
        db.user.findMany({ where: { role: { in: ['family', 'caretaker', 'nurse', 'doctor'] } }, orderBy: { createdAt: 'desc' }, take, select: { id: true, name: true, role: true, createdAt: true } }),
        db.prescription.findMany({ orderBy: { createdAt: 'desc' }, take, select: { id: true, createdAt: true, uploadedBy: actor, patient } }),
      ]);
      const decided = decisions.length ? await db.careUpdate.findMany({ where: { id: { in: decisions.map((d) => d.subjectId) } }, select: { id: true, patient } }) : [];
      const patientOfUpdate = new Map(decided.map((c) => [c.id, c.patient.name]));
      const item = (id: string, type: ActivityType, who: { name: string; role: UserRole }, patientName: string | null, at: Date, description: string): Activity => ({
        id,
        type,
        actor: { name: who.name, role: who.role },
        patient: patientName ? { name: patientName } : null,
        timestamp: at.toISOString(),
        description,
      });
      const all: Activity[] = [
        ...submitted.map((c) => item(`cu-${c.id}-${c.version}`, 'care_update_submitted', c.caretaker, c.patient.name, c.submittedAt, c.kind === 'task' ? `Task completed for ${c.patient.name}` : `Care update for ${c.patient.name}`)),
        ...decisions.map((d) => item(`ar-${d.id}`, d.decision === 'approved' ? 'care_update_approved' : 'care_update_rejected', d.decidedBy, patientOfUpdate.get(d.subjectId) ?? null, d.decidedAt, `Care update ${d.decision}`)),
        ...checkIns.map((v) => item(`in-${v.id}`, 'visit_checked_in', v.caretaker, v.patient.name, v.checkInAt as Date, `Checked in at ${v.patient.name}`)),
        ...completed.map((v) => item(`out-${v.id}`, 'visit_completed', v.caretaker, v.patient.name, v.checkOutAt as Date, `Visit completed for ${v.patient.name}`)),
        ...missed.map((v) => item(`miss-${v.id}`, 'visit_missed', v.caretaker, v.patient.name, v.updatedAt, `Visit missed for ${v.patient.name}`)),
        ...alerts.map((a) => item(`al-${a.id}`, 'concern_reported', a.reportedBy, a.patient.name, a.createdAt, a.title)),
        ...registrations.map((u) => item(`reg-${u.id}`, u.role === 'family' ? 'family_registered' : 'caretaker_registered', { name: u.name, role: u.role }, null, u.createdAt, u.role === 'family' ? 'Family member registered' : 'Care team member registered')),
        ...prescriptions.map((p) => item(`rx-${p.id}`, 'prescription_uploaded', p.uploadedBy, p.patient.name, p.createdAt, `Prescription for ${p.patient.name}`)),
      ];
      return all.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, limit);
    });
  },
};

import type { StaffVisit, UserRole, Visit } from '@fc/contracts';
import type { CareUpdateStatus, VisitStatus } from '../../generated/prisma/enums';
import { istInstant } from '../../common/utils/ist';
import { settingsService } from '../settings/settings.service';

/** Columns needed to build a `Visit` (admin and family views). */
export const visitSelect = {
  id: true,
  date: true,
  startTime: true,
  endTime: true,
  status: true,
  checkInAt: true,
  checkOutAt: true,
  internalNotes: true,
  patient: { select: { id: true, name: true } },
  caretaker: { select: { id: true, name: true, role: true } },
} as const;

export interface VisitRow {
  id: string;
  date: Date;
  startTime: Date;
  endTime: Date;
  status: VisitStatus;
  checkInAt: Date | null;
  checkOutAt: Date | null;
  internalNotes: string | null;
  patient: { id: string; name: string };
  caretaker: { id: string; name: string; role: UserRole };
}

/**
 * "Now" and the grace after the start before a visit without check-in counts as delayed
 * (settings.system.missedVisitGraceMinutes; the visit sweep marks it missed at the same moment).
 */
export interface VisitClock {
  now: number;
  graceMs: number;
}

export async function visitClock(now = Date.now()): Promise<VisitClock> {
  const { missedVisitGraceMinutes } = await settingsService.system();
  return { now, graceMs: missedVisitGraceMinutes * 60_000 };
}

export const visitStart = (v: Pick<VisitRow, 'date' | 'startTime'>) => istInstant(v.date, v.startTime);
export const visitEnd = (v: Pick<VisitRow, 'date' | 'endTime'>) => istInstant(v.date, v.endTime);

export const isDelayed = (v: Pick<VisitRow, 'date' | 'startTime' | 'status' | 'checkInAt'>, clock: VisitClock) =>
  v.status === 'scheduled' && !v.checkInAt && clock.now > visitStart(v).getTime() + clock.graceMs;

/** visits row → Visit for admins (date + IST times → ISO start/end, internal notes included). */
export function toVisit(row: VisitRow, clock: VisitClock): Visit {
  return {
    _id: row.id,
    patient: { _id: row.patient.id, name: row.patient.name },
    caretaker: { _id: row.caretaker.id, name: row.caretaker.name, role: row.caretaker.role },
    start: visitStart(row).toISOString(),
    end: visitEnd(row).toISOString(),
    status: row.status,
    checkInAt: row.checkInAt?.toISOString() ?? null,
    checkOutAt: row.checkOutAt?.toISOString() ?? null,
    delayed: isDelayed(row, clock),
    ...(row.internalNotes ? { notes: row.internalNotes } : {}),
  };
}

/** Family view: never internal notes or check-in locations; links the approved care update, if any. */
export function toFamilyVisit(row: VisitRow & { careUpdates: Array<{ id: string }> }, clock: VisitClock): Visit {
  const { notes: _internal, ...visit } = toVisit(row, clock);
  return { ...visit, careUpdateId: row.careUpdates[0]?.id ?? null };
}

/** Columns for the care team's own visit list (StaffVisit). */
export const staffVisitSelect = {
  id: true,
  patientId: true,
  date: true,
  startTime: true,
  endTime: true,
  status: true,
  checkInAt: true,
  checkOutAt: true,
  patient: { select: { id: true, name: true, addressArea: true, addressCity: true } },
  // The visit report only: a task sent on its own (ADR 0017) does not make a visit look reported.
  careUpdates: { where: { kind: 'visit' }, orderBy: { submittedAt: 'desc' }, take: 1, select: { id: true, status: true } },
} as const;

export interface StaffVisitRow {
  id: string;
  patientId: string;
  date: Date;
  startTime: Date;
  endTime: Date;
  status: VisitStatus;
  checkInAt: Date | null;
  checkOutAt: Date | null;
  patient: { id: string; name: string; addressArea: string | null; addressCity: string | null };
  careUpdates: Array<{ id: string; status: CareUpdateStatus }>;
}

/** `progress` is shown while the visit is in progress; tasks are ticked on the phone, so done starts at 0. */
export function toStaffVisit(row: StaffVisitRow, taskCount?: number): StaffVisit {
  const update = row.careUpdates[0];
  return {
    _id: row.id,
    patient: { _id: row.patient.id, name: row.patient.name, area: row.patient.addressArea ?? row.patient.addressCity ?? '' },
    start: visitStart(row).toISOString(),
    end: visitEnd(row).toISOString(),
    status: row.status,
    checkInAt: row.checkInAt?.toISOString() ?? null,
    checkOutAt: row.checkOutAt?.toISOString() ?? null,
    progress: row.status === 'in_progress' && taskCount !== undefined ? { done: 0, total: taskCount } : null,
    careUpdate: update ? { _id: update.id, status: update.status } : null,
  };
}

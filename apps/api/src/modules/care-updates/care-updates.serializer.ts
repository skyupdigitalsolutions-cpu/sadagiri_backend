import type { CareUpdate, CareUpdateHistoryEntry, StaffCareUpdate, VitalsRecord } from '@fc/contracts';
import { notFound } from '../../common/errors';
import { istInstant } from '../../common/utils/ist';
import type { Prisma } from '../../generated/prisma/client';
import { signedUrlOrNull, storedFileSelect } from '../../infra/storage/storage';

/** Everything any view needs; each view below decides what leaves the API. */
export const careUpdateSelect = {
  id: true,
  patientId: true,
  caretakerId: true,
  visitId: true,
  kind: true,
  planTaskId: true,
  completedAt: true,
  withdrawnAt: true,
  visitDate: true,
  checkInAt: true,
  checkOutAt: true,
  withinRadius: true,
  temperatureF: true,
  bpSystolic: true,
  bpDiastolic: true,
  pulse: true,
  spo2: true,
  weightKg: true,
  bloodSugar: true,
  nutrition: true,
  mobility: true,
  notes: true,
  status: true,
  reviewedAt: true,
  rejectionReason: true,
  rejectionCategory: true,
  clientUpdatedAt: true,
  submittedAt: true,
  version: true,
  updatedAt: true,
  patient: { select: { id: true, name: true } },
  caretaker: { select: { id: true, name: true, role: true } },
  reviewedBy: { select: { id: true, name: true } },
  visit: { select: { id: true, date: true, startTime: true, endTime: true } },
  tasks: { orderBy: { sortOrder: 'asc' }, select: { id: true, carePlanTaskId: true, title: true, category: true, done: true, note: true } },
  concerns: { orderBy: { reportedAt: 'desc' }, take: 1, select: { severity: true, description: true } },
  photos: { orderBy: { sortOrder: 'asc' }, select: { caption: true, upload: { select: storedFileSelect } } },
} as const satisfies Prisma.CareUpdateSelect;
export type CareUpdateRow = Prisma.CareUpdateGetPayload<{ select: typeof careUpdateSelect }>;

export type CareUpdateView = 'admin' | 'staff' | 'family';

const num = (d: { toNumber(): number } | null) => (d === null ? null : d.toNumber());

function vitalsOf(r: CareUpdateRow): VitalsRecord {
  const all: VitalsRecord = {
    temperatureF: num(r.temperatureF),
    pulse: r.pulse,
    systolic: r.bpSystolic,
    diastolic: r.bpDiastolic,
    spo2: r.spo2,
    bloodSugar: r.bloodSugar,
    weightKg: num(r.weightKg),
  };
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== null)) as VitalsRecord;
}

function visitOf(r: CareUpdateRow): CareUpdate['visit'] {
  if (r.visit) return { _id: r.visit.id, start: istInstant(r.visit.date, r.visit.startTime).toISOString(), end: istInstant(r.visit.date, r.visit.endTime).toISOString() };
  const day = istInstant(r.visitDate, new Date('1970-01-01T00:00:00Z')).toISOString();
  return { _id: r.visitId ?? r.id, start: day, end: day };
}

/** Signed photo URLs. Only called for a caller who may see this update (the family view: approved only). */
async function photosOf(r: CareUpdateRow): Promise<CareUpdate['photos']> {
  const out: CareUpdate['photos'] = [];
  for (const p of r.photos) {
    const url = await signedUrlOrNull(p.upload, { disposition: 'inline' });
    const thumbnailUrl = await signedUrlOrNull(p.upload, { disposition: 'inline', variant: 'thumbnail' });
    if (url) out.push({ _id: p.upload.id, url, ...(thumbnailUrl ? { thumbnailUrl } : {}), ...(p.caption ? { caption: p.caption } : {}) });
  }
  return out;
}

/** What every view shares: never the review, location result or the draft-only fields. */
async function common(r: CareUpdateRow): Promise<CareUpdate> {
  const concern = r.concerns[0];
  return {
    _id: r.id,
    kind: r.kind,
    patient: { _id: r.patient.id, name: r.patient.name },
    visit: visitOf(r),
    submittedBy: { _id: r.caretaker.id, name: r.caretaker.name, role: r.caretaker.role },
    status: r.status,
    version: r.version,
    submittedAt: r.submittedAt.toISOString(),
    checkInAt: r.checkInAt?.toISOString() ?? null,
    checkOutAt: r.checkOutAt?.toISOString() ?? null,
    ...(r.kind === 'task' ? { completedAt: r.completedAt?.toISOString() ?? null } : {}),
    tasks: r.tasks.map((t) => ({ title: t.title, category: t.category, done: t.done, ...(t.note ? { note: t.note } : {}) })),
    vitals: vitalsOf(r),
    notes: r.notes,
    photos: await photosOf(r),
    concern: concern ? { severity: concern.severity, description: concern.description } : null,
  };
}

/** The reviewer and, for a rejection, the reason and category. Admin and the submitting staff member only. */
function reviewOf(r: CareUpdateRow): CareUpdate['review'] {
  if (!r.reviewedBy || !r.reviewedAt || r.status === 'pending_approval') return null;
  return {
    reviewer: { _id: r.reviewedBy.id, name: r.reviewedBy.name },
    at: r.reviewedAt.toISOString(),
    ...(r.status === 'rejected' && r.rejectionReason ? { reason: r.rejectionReason } : {}),
    ...(r.status === 'rejected' && r.rejectionCategory ? { category: r.rejectionCategory } : {}),
  };
}

/** Admin: everything, including the review and the location check. */
export async function toAdminCareUpdate(r: CareUpdateRow): Promise<CareUpdate> {
  return {
    ...(await common(r)),
    ...(r.withinRadius !== null ? { withinRadius: r.withinRadius } : {}),
    review: reviewOf(r),
    unreviewed: r.status === 'pending_approval',
  };
}

/** The submitting staff member: the review (to fix a rejection) and the draft fields to reopen it. */
export async function toStaffCareUpdate(r: CareUpdateRow): Promise<StaffCareUpdate> {
  return {
    ...(await common(r)),
    ...(r.withinRadius !== null ? { withinRadius: r.withinRadius } : {}),
    review: reviewOf(r),
    ...(r.nutrition ? { nutrition: r.nutrition as unknown as NonNullable<StaffCareUpdate['nutrition']> } : {}),
    ...(r.mobility ? { mobility: r.mobility as unknown as NonNullable<StaffCareUpdate['mobility']> } : {}),
    // Index-aligned with tasks (care-mobile draftFromRejected); a task whose plan task was deleted keeps its row id.
    taskIds: r.tasks.map((t) => t.carePlanTaskId ?? t.id),
    ...(r.kind === 'task' ? { withdrawnAt: r.withdrawnAt?.toISOString() ?? null } : {}),
  };
}

/**
 * Family: approved updates only (the approval gate). Anything else is refused here as well as in the
 * queries, so a query mistake cannot leak an unapproved report. No review, reason, category, location
 * result, nutrition/mobility drafts or task ids.
 */
export async function toFamilyCareUpdate(r: CareUpdateRow): Promise<CareUpdate> {
  if (r.status !== 'approved') throw notFound();
  return common(r);
}

export function toView(view: CareUpdateView): (r: CareUpdateRow) => Promise<CareUpdate> {
  return view === 'admin' ? toAdminCareUpdate : view === 'staff' ? toStaffCareUpdate : toFamilyCareUpdate;
}

export interface HistoryRow {
  action: CareUpdateHistoryEntry['action'];
  at: Date;
  version: number;
  actor: { name: string; role: CareUpdateHistoryEntry['role'] };
  reason?: string | null;
}

export function toHistoryEntry(h: HistoryRow): CareUpdateHistoryEntry {
  return { action: h.action, actor: h.actor.name, role: h.actor.role, timestamp: h.at.toISOString(), version: h.version, ...(h.reason ? { reason: h.reason } : {}) };
}


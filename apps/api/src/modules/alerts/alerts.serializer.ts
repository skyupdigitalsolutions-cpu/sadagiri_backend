import type { Alert, StaffAlertDetail } from '@fc/contracts';
import type { Prisma } from '../../generated/prisma/client';
import { ageOn } from '../../common/utils/ist';

/** Admin Alert: the patient with age, active plan and caretaker, the reporter, assignee and the timeline. */
export const alertSelect = {
  id: true,
  reference: true,
  source: true,
  patientId: true,
  severity: true,
  title: true,
  description: true,
  status: true,
  reportedById: true,
  assignedToId: true,
  resolutionNotes: true,
  version: true,
  createdAt: true,
  patient: {
    select: {
      id: true,
      name: true,
      dateOfBirth: true,
      gender: true,
      carePlans: { where: { status: 'active' }, orderBy: { startDate: 'desc' }, take: 1, select: { name: true } },
      assignments: { where: { unassignedAt: null, role: { in: ['caretaker', 'nurse'] } }, orderBy: { assignedAt: 'asc' }, take: 1, select: { staff: { select: { name: true } } } },
    },
  },
  reportedBy: { select: { id: true, name: true, role: true } },
  assignedTo: { select: { id: true, name: true } },
  events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { action: true, status: true, note: true, createdAt: true, actor: { select: { name: true } } } },
} as const satisfies Prisma.AlertSelect;
export type AlertRow = Prisma.AlertGetPayload<{ select: typeof alertSelect }>;

export function toAlert(row: AlertRow): Alert {
  const p = row.patient;
  return {
    _id: row.id,
    patient: { _id: p.id, name: p.name, age: ageOn(p.dateOfBirth), gender: p.gender, carePlan: p.carePlans[0]?.name ?? null, caretaker: p.assignments[0]?.staff.name ?? null },
    severity: row.severity,
    title: row.title,
    description: row.description,
    reportedBy: { _id: row.reportedBy.id, name: row.reportedBy.name, role: row.reportedBy.role },
    assignedTo: row.assignedTo ? { _id: row.assignedTo.id, name: row.assignedTo.name } : null,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    resolutionNotes: row.resolutionNotes,
    timeline: row.events.map((e) => ({
      action: e.action,
      actor: e.actor.name,
      timestamp: e.createdAt.toISOString(),
      ...(e.status ? { status: e.status } : {}),
      ...(e.note ? { note: e.note } : {}),
    })),
  };
}

/** StaffAlertDetail (care team): what they need to act, nothing about the admin workflow. */
export const staffAlertSelect = {
  id: true,
  reference: true,
  title: true,
  description: true,
  severity: true,
  status: true,
  createdAt: true,
  reportedBy: { select: { name: true, role: true, mobile: true } },
  patient: { select: { id: true, name: true, addressStreet: true, addressArea: true, addressCity: true, addressPincode: true, addressLandmark: true } },
} as const satisfies Prisma.AlertSelect;
type StaffAlertRow = Prisma.AlertGetPayload<{ select: typeof staffAlertSelect }>;

export function toStaffAlertDetail(row: StaffAlertRow): StaffAlertDetail {
  const p = row.patient;
  const address = [p.addressStreet, p.addressLandmark, p.addressArea, p.addressCity, p.addressPincode].filter((s): s is string => !!s && s.trim() !== '').join(', ');
  return {
    _id: row.id,
    reference: row.reference,
    title: row.title,
    description: row.description,
    severity: row.severity,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    reportedBy: { name: row.reportedBy.name, role: row.reportedBy.role, mobile: row.reportedBy.mobile },
    patient: { _id: p.id, name: p.name, area: p.addressArea ?? p.addressCity ?? '', address },
  };
}

import type { StaffMember, StaffRole } from '@fc/contracts';
import type { StaffMemberRow } from './caretakers.repository';

/** users row (caretaker / nurse / doctor) → StaffMember. Optional fields appear only when set. */
export function toStaffMember(row: StaffMemberRow): StaffMember {
  return {
    _id: row.id,
    name: row.name,
    role: row.role as StaffRole,
    mobile: row.mobile,
    ...(row.email ? { email: row.email } : {}),
    accountStatus: row.accountStatus,
    assignedPatients: row._count.assignments,
    joinedAt: row.createdAt.toISOString(),
    ...(row.specialisation ? { specialization: row.specialisation } : {}),
    ...(row.registrationNumber ? { registrationNumber: row.registrationNumber } : {}),
    onLeaveUntil: row.onLeaveUntil?.toISOString() ?? null,
    ...(row.addressStreet ? { address: row.addressStreet } : {}),
    ...(row.qualification ? { qualification: row.qualification } : {}),
    ...(row.governmentIdType ? { govIdType: row.governmentIdType } : {}),
    ...(row.governmentIdLast4 ? { govIdLastFour: row.governmentIdLast4 } : {}),
    rejectionReason: row.rejectionReason,
  };
}

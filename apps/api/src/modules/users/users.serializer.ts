import type { FamilyProfile, ProfileChangeRequest, StaffProfile } from '@fc/contracts';
import type { AccountStatus, GovernmentIdType, ProfileChangeField, RequestStatus, Relationship, Role } from '../../generated/prisma/enums';
import { signedUrlOrNull, type StoredFileRef } from '../../infra/storage/storage';

export interface ChangeRequestRow {
  id: string;
  field: ProfileChangeField;
  value: string;
  uploadId: string | null;
  status: RequestStatus;
  requestedAt: Date;
}

export function toChangeRequest(row: ChangeRequestRow): ProfileChangeRequest {
  return { _id: row.id, field: row.field, value: row.value, fileId: row.uploadId, status: row.status, requestedAt: row.requestedAt.toISOString() };
}

export interface FamilyProfileRow {
  id: string;
  name: string;
  mobile: string;
  email: string | null;
  accountStatus: AccountStatus;
  approvedAt: Date | null;
  createdAt: Date;
}

export function toFamilyProfile(row: FamilyProfileRow, link: { relationship: Relationship; patient: { id: string; name: string } }): FamilyProfile {
  return {
    _id: row.id,
    fullName: row.name,
    mobile: row.mobile,
    ...(row.email ? { email: row.email } : {}),
    relationship: link.relationship,
    linkedPatient: { _id: link.patient.id, name: link.patient.name },
    accountStatus: row.accountStatus === 'deactivated' ? 'deactivated' : 'active',
    memberSince: (row.approvedAt ?? row.createdAt).toISOString(),
  };
}

export interface StaffProfileRow {
  id: string;
  name: string;
  role: Role;
  mobile: string;
  addressStreet: string | null;
  approvedAt: Date | null;
  governmentIdType: GovernmentIdType | null;
  governmentIdLast4: string | null;
  qualification: string | null;
  experience: string | null;
  specialisation: string | null;
  registrationNumber: string | null;
  clinic: string | null;
  trustedPrescriber: boolean;
  photoUpload: StoredFileRef | null;
  profileChanges: ChangeRequestRow[];
}

/** Optional profile fields appear only when set; doctors also get registration number, clinic and trustedPublisher. */
export async function toStaffProfile(row: StaffProfileRow, stats: StaffProfile['stats']): Promise<StaffProfile> {
  const pending = row.profileChanges[0];
  return {
    _id: row.id,
    fullName: row.name,
    role: row.role as StaffProfile['role'],
    mobile: row.mobile,
    address: row.addressStreet ?? '',
    photoUrl: await signedUrlOrNull(row.photoUpload),
    approvedAt: row.approvedAt?.toISOString() ?? null,
    govId: { type: row.governmentIdType ?? 'aadhaar', last4: row.governmentIdLast4 ?? '' },
    ...(row.qualification ? { qualification: row.qualification } : {}),
    ...(row.experience ? { experience: row.experience } : {}),
    ...(row.specialisation ? { specialization: row.specialisation } : {}),
    ...(row.role === 'doctor'
      ? { ...(row.registrationNumber ? { registrationNumber: row.registrationNumber } : {}), ...(row.clinic ? { clinic: row.clinic } : {}), trustedPublisher: row.trustedPrescriber }
      : {}),
    stats,
    pendingChange: pending ? toChangeRequest(pending) : null,
  };
}

import type { SessionUser } from '@fc/contracts';
import type { AccountStatus, Role } from '../../generated/prisma/enums';
import { signedUrlOrNull, type StoredFileRef } from '../../infra/storage/storage';

export interface SessionUserRow {
  id: string;
  name: string;
  role: Role;
  mobile: string;
  email: string | null;
  accountStatus: AccountStatus;
  photoUpload?: StoredFileRef | null;
  familyLinks: { patient: { id: string; name: string } }[];
}

/** users row → SessionUser (id → _id, name → fullName, linked patient for family members). */
export async function toSessionUser(row: SessionUserRow): Promise<SessionUser> {
  const link = row.familyLinks[0];
  return {
    _id: row.id,
    fullName: row.name,
    role: row.role,
    mobile: row.mobile,
    ...(row.email ? { email: row.email } : {}),
    accountStatus: row.accountStatus,
    ...(row.role === 'family' ? { linkedPatient: link ? { _id: link.patient.id, fullName: link.patient.name } : null } : {}),
    // Short-lived signed URL (files are never returned as storage keys).
    avatarUrl: await signedUrlOrNull(row.photoUpload),
  };
}

/** "+919812345210" → "+91 98••• ••210" (forgot-password screen). */
export function maskMobile(e164: string): string {
  const m = /^\+91(\d{10})$/.exec(e164);
  if (!m?.[1]) return '••••••••••';
  const d = m[1];
  return `+91 ${d.slice(0, 2)}••• ••${d.slice(7)}`;
}

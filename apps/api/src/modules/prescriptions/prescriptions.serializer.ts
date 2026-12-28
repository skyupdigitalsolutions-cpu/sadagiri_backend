import type { Prescription, StaffPrescription, UserRole } from '@fc/contracts';
import type { Prisma } from '../../generated/prisma/client';
import type { PrescriptionStatus } from '../../generated/prisma/enums';
import { notFound } from '../../common/errors';
import { isoDay } from '../../common/utils/ist';
import { signedUrlOrNull, storedFileSelect } from '../../infra/storage/storage';

export const prescriptionSelect = {
  id: true,
  patientId: true,
  doctorId: true,
  prescribedOn: true,
  diagnosis: true,
  medicines: true,
  medicationDetails: true,
  notes: true,
  status: true,
  publishedDirectly: true,
  reviewedAt: true,
  rejectionReason: true,
  version: true,
  createdAt: true,
  patient: { select: { id: true, name: true } },
  doctor: { select: { id: true, name: true, specialisation: true, registrationNumber: true } },
  uploadedBy: { select: { id: true, name: true, role: true } },
  reviewedBy: { select: { id: true, name: true } },
  upload: { select: { ...storedFileSelect, sizeBytes: true } },
} as const satisfies Prisma.PrescriptionSelect;

export interface PrescriptionRow {
  id: string;
  patientId: string;
  doctorId: string;
  prescribedOn: Date;
  diagnosis: string | null;
  medicines: Prisma.JsonValue;
  medicationDetails: string | null;
  notes: string | null;
  status: PrescriptionStatus;
  publishedDirectly: boolean;
  reviewedAt: Date | null;
  rejectionReason: string | null;
  version: number;
  createdAt: Date;
  patient: { id: string; name: string };
  doctor: { id: string; name: string; specialisation: string | null; registrationNumber: string | null };
  uploadedBy: { id: string; name: string; role: UserRole };
  reviewedBy: { id: string; name: string } | null;
  upload: { id: string; storageKey: string; mimeType: string; fileName: string; sizeBytes: number };
}

type Medicine = Prescription['medicines'][number];
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** medicines is JSONB written only by this module (validated on the way in); read it defensively anyway. */
function medicinesOf(json: Prisma.JsonValue): Medicine[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((m) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return [];
    const o = m as Record<string, unknown>;
    const instructions = str(o.instructions);
    return [{ name: str(o.name), dosage: str(o.dosage), frequency: str(o.frequency), duration: str(o.duration), ...(instructions ? { instructions } : {}) }];
  });
}

/**
 * Fields every view shares. fileUrl is '' unless `withFile`: admins and families open the file through the
 * download endpoint, which records every download in the audit trail; only the doctor's own copy is signed.
 */
async function common(row: PrescriptionRow, withFile: boolean): Promise<Prescription> {
  const { doctor } = row;
  return {
    _id: row.id,
    patient: { _id: row.patient.id, name: row.patient.name },
    doctor: { _id: doctor.id, name: doctor.name, ...(doctor.specialisation ? { specialization: doctor.specialisation } : {}), ...(doctor.registrationNumber ? { registrationNumber: doctor.registrationNumber } : {}) },
    uploadedBy: { _id: row.uploadedBy.id, name: row.uploadedBy.name, role: row.uploadedBy.role },
    status: row.status,
    uploadedAt: row.createdAt.toISOString(),
    prescribedOn: isoDay(row.prescribedOn),
    fileName: row.upload.fileName,
    fileUrl: withFile ? ((await signedUrlOrNull(row.upload)) ?? '') : '',
    fileType: row.upload.mimeType,
    fileSize: row.upload.sizeBytes,
    ...(row.diagnosis ? { diagnosis: row.diagnosis } : {}),
    medicines: medicinesOf(row.medicines),
    ...(row.medicationDetails ? { medicationDetails: row.medicationDetails } : {}),
    ...(row.notes ? { notes: row.notes } : {}),
  };
}

const reviewOf = (row: PrescriptionRow): Prescription['review'] =>
  row.reviewedBy && row.reviewedAt ? { reviewer: { _id: row.reviewedBy.id, name: row.reviewedBy.name }, at: row.reviewedAt.toISOString(), ...(row.rejectionReason ? { reason: row.rejectionReason } : {}) } : null;

/** Admin view: every status, with the review (and rejection reason). */
export async function toAdminPrescription(row: PrescriptionRow): Promise<Prescription> {
  return { ...(await common(row, false)), review: reviewOf(row) };
}

/** Family view: approved only (defence in depth behind the query), and no review or reason. */
export async function toFamilyPrescription(row: PrescriptionRow): Promise<Prescription> {
  if (row.status !== 'approved') throw notFound();
  return common(row, false);
}

/** The prescribing doctor's own copy: with the review, version, a signed file link, and medicationDetails always present ('' when none). */
export async function toStaffPrescription(row: PrescriptionRow): Promise<StaffPrescription> {
  return {
    ...(await common(row, true)),
    review: reviewOf(row),
    medicationDetails: row.medicationDetails ?? '',
    version: row.version,
    publishedDirectly: row.publishedDirectly,
  };
}

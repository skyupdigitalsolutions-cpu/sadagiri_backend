/** Rows for the prescriptions, medical records, doctor visits and alerts tests (as the services select them). */
import { ADMIN, D, DOCTOR, PATIENT, STAFF } from './care-update-fixtures';

export const RX = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
export const RX_FILE = 'bbbbbbbb-bbbb-4bbb-8bbb-0000000000a1';
export const RX_FILE_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-0000000000a2';
export const RECORD = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
export const RECORD_FILE = 'bbbbbbbb-bbbb-4bbb-8bbb-0000000000b1';
export const ALERT = 'ffffffff-ffff-4fff-8fff-fffffffffff1';
export const EM_PHOTO = 'bbbbbbbb-bbbb-4bbb-8bbb-0000000000c1';
export const OTHER_DOCTOR = '88888888-8888-4888-8888-000000000002';
export const RX_REJECT_REASON = 'The dosage for metformin is missing; please add it and upload again';

export const docFile = (id: string, context = 'prescription') => ({ id, storageKey: `${context}/${id}.pdf`, mimeType: 'application/pdf', fileName: `${id}.pdf`, sizeBytes: 20480, context });

export function rxRow(over: Record<string, unknown> = {}) {
  return {
    id: RX,
    patientId: PATIENT,
    doctorId: DOCTOR,
    prescribedOn: D('2026-12-23'),
    diagnosis: 'Type 2 diabetes',
    medicines: [{ name: 'Metformin 500 mg', dosage: '1 tablet', frequency: 'Twice daily', duration: '30 days' }],
    medicationDetails: null as string | null,
    notes: null as string | null,
    status: 'pending' as 'pending' | 'approved' | 'rejected',
    publishedDirectly: false,
    reviewedAt: null as Date | null,
    rejectionReason: null as string | null,
    version: 1,
    createdAt: new Date('2026-12-24T04:00:00Z'),
    patient: { id: PATIENT, name: 'Lakshmi Devi' },
    doctor: { id: DOCTOR, name: 'Meera Rao', specialisation: 'General physician', registrationNumber: 'KMC-12345' },
    uploadedBy: { id: DOCTOR, name: 'Meera Rao', role: 'doctor' as const },
    reviewedBy: null as { id: string; name: string } | null,
    upload: { id: RX_FILE, storageKey: `prescription/${RX_FILE}.pdf`, mimeType: 'application/pdf', fileName: 'rx-lakshmi.pdf', sizeBytes: 20480 },
    ...over,
  };
}
export const rxApproved = (over: Record<string, unknown> = {}) => rxRow({ status: 'approved', reviewedAt: new Date('2026-12-24T05:00:00Z'), reviewedBy: { id: ADMIN, name: 'Kavya Admin' }, ...over });
export const rxRejected = (over: Record<string, unknown> = {}) => rxRow({ status: 'rejected', reviewedAt: new Date('2026-12-24T05:00:00Z'), reviewedBy: { id: ADMIN, name: 'Kavya Admin' }, rejectionReason: RX_REJECT_REASON, ...over });

export function recordRow(over: Record<string, unknown> = {}) {
  return {
    id: RECORD,
    patientId: PATIENT,
    title: 'HbA1c report, December',
    type: 'lab_report' as const,
    status: 'approved' as 'approved' | 'archived',
    createdAt: new Date('2026-12-24T06:00:00Z'),
    patient: { name: 'Lakshmi Devi' },
    uploadedBy: { id: ADMIN, name: 'Kavya Admin', role: 'admin' as const },
    upload: { id: RECORD_FILE, storageKey: `medical_record/${RECORD_FILE}.pdf`, mimeType: 'application/pdf', fileName: 'hba1c.pdf', sizeBytes: 51200 },
    ...over,
  };
}

export function alertRow(over: Record<string, unknown> = {}) {
  return {
    id: ALERT,
    reference: 'EM-2612-0007',
    source: 'emergency' as 'emergency' | 'concern',
    patientId: PATIENT,
    severity: 'high' as const,
    title: 'Emergency reported',
    description: 'She slipped in the bathroom and hurt her wrist.',
    status: 'open' as 'open' | 'assigned' | 'in_progress' | 'resolved' | 'closed',
    reportedById: STAFF,
    assignedToId: null as string | null,
    resolutionNotes: null as string | null,
    version: 1,
    createdAt: new Date('2026-12-24T04:10:00Z'),
    patient: {
      id: PATIENT,
      name: 'Lakshmi Devi',
      dateOfBirth: D('1948-03-02'),
      gender: 'female' as const,
      carePlans: [{ name: 'Daily diabetes care' }],
      assignments: [{ staff: { name: 'Asha Nair' } }],
    },
    reportedBy: { id: STAFF, name: 'Asha Nair', role: 'caretaker' as const },
    assignedTo: null as { id: string; name: string } | null,
    events: [{ action: 'reported' as const, status: 'open' as const, note: null as string | null, createdAt: new Date('2026-12-24T04:10:00Z'), actor: { name: 'Asha Nair' } }],
    ...over,
  };
}

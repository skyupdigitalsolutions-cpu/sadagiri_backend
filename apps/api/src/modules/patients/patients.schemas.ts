import { z } from 'zod';
import { PATIENT_STATUSES } from '@fc/contracts';
import { mobileSchema, patientSchema } from '@fc/validation';
import { allOr, pageQueryShape } from '../../common/schemas';

/** Phone numbers on the patient record (contact_number / emergency_contact_mobile are VARCHAR(15)). */
const phone = mobileSchema.refine((v) => v.length <= 15, 'mobile.invalid');

/**
 * PatientUpsertRequest: the admin form's schema (packages/validation), re-checked here, plus `version` on
 * PUT. The date of birth is a calendar date: only its YYYY-MM-DD part is kept.
 */
export const patientBody = patientSchema;
export const patientExtras = z.object({
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}/, 'patient.dobRequired'),
  contactNumber: phone,
  emergencyContact: z.object({ number: phone }),
  version: z.coerce.number().int().min(1).optional(),
});
export type PatientInput = z.output<typeof patientBody>;

export const patientListQuery = z.object({
  ...pageQueryShape,
  status: allOr(PATIENT_STATUSES),
  hasCarePlan: allOr(['with', 'without']),
  hasFamily: allOr(['linked', 'not_linked']),
});
export type PatientListFilters = z.output<typeof patientListQuery>;

export const checkMobileQuery = z.object({ number: mobileSchema, excludeId: z.string().optional() });
export const checkDuplicateQuery = z.object({
  name: z.string().trim().min(1, 'required').max(100, 'maxLength'),
  dob: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}/, 'patient.dobRequired')
    .transform((v) => v.slice(0, 10)),
  excludeId: z.string().optional(),
});
export const lookupQuery = z.object({ search: z.string().trim().max(100, 'maxLength').default('') });
export const assignedQuery = z.object({ q: z.string().trim().max(100, 'maxLength').default('') });
export const vitalsQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(14) });
export const patientVisitsQuery = z.object({
  scope: z.enum(['upcoming', 'past']).default('upcoming'),
  limit: z.coerce.number().int().min(1).max(50).default(5),
});

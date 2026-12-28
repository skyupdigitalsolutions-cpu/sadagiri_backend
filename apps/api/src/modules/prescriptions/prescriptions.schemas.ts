import { z } from 'zod';
import { PRESCRIPTION_STATUSES } from '@fc/contracts';
import { allOr, pageQueryShape } from '../../common/schemas';
import { isoDay, istDate } from '../../common/utils/ist';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (v: string) => DAY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const day = z.string().trim().refine(validDay, 'INVALID_DATE_RANGE');
/** Optional text: blank → undefined. */
const optionalText = (max: number, key = 'maxLength') =>
  z
    .string()
    .trim()
    .max(max, key)
    .optional()
    .transform((v) => (v ? v : undefined));

/* ───────────── Queries ───────────── */

/** GET /prescriptions (admin, family). Family: status is ignored (always approved) and patientId must be theirs. */
export const prescriptionListQuery = z
  .object({
    ...pageQueryShape,
    patientId: z.string().trim().optional(),
    status: allOr(PRESCRIPTION_STATUSES),
    startDate: day.optional(),
    endDate: day.optional(),
  })
  .refine((q) => !q.startDate || !q.endDate || q.startDate <= q.endDate, { path: ['endDate'], message: 'INVALID_DATE_RANGE' });
export type PrescriptionListQuery = z.output<typeof prescriptionListQuery>;

/** GET /prescriptions/mine (doctor). */
export const mineQuery = z.object({ page: pageQueryShape.page, limit: pageQueryShape.limit, status: allOr(PRESCRIPTION_STATUSES) });
export type MineQuery = z.output<typeof mineQuery>;

/* ───────────── Upload / correction ───────────── */

const medicine = z.object({
  name: z.string({ message: 'rx.medicine' }).trim().min(1, 'rx.medicine').max(200, 'maxLength'),
  dosage: z.string().trim().max(100, 'maxLength').default(''),
  frequency: z.string().trim().max(100, 'maxLength').default(''),
  duration: z.string().trim().max(100, 'maxLength').default(''),
  instructions: optionalText(300),
});

/**
 * PrescriptionCreateRequest (POST /prescriptions and the doctor's PUT /prescriptions/:id). The shared
 * prescriptionUploadSchema covers the phone form (medicationDetails 10–2000, date not in the future in IST);
 * admins send a medicines list instead, so at least one of the two is required (DB CHECK prescriptions_has_details).
 */
export const prescriptionBody = z
  .object({
    patientId: z.string({ message: 'rx.patient' }).trim().min(1, 'rx.patient'),
    prescribedOn: z
      .string({ message: 'rx.date' })
      .trim()
      .refine(validDay, 'rx.date')
      .refine((v) => v <= isoDay(istDate()), 'rx.dateFuture'),
    fileId: z.string({ message: 'rx.file' }).trim().min(1, 'rx.file'),
    medicationDetails: z
      .string()
      .trim()
      .optional()
      .transform((v) => (v ? v : undefined))
      .refine((v) => v === undefined || (v.length >= 10 && v.length <= 2000), 'rx.details'),
    medicines: z.array(medicine).max(30, 'maxLength').default([]),
    diagnosis: optionalText(300),
    notes: optionalText(2000),
    doctorId: z.string().trim().optional(),
  })
  .refine((b) => b.medicines.length > 0 || b.medicationDetails !== undefined, { path: ['medicines'], message: 'rx.medicines' });
export type PrescriptionInput = z.output<typeof prescriptionBody>;

/** POST /prescriptions/:id/reject: a clear reason (the doctor sees it when correcting). */
export const rejectBody = z.object({
  reason: z.string({ message: 'reject.reasonShort' }).trim().min(10, 'reject.reasonShort').max(1000, 'maxLength'),
});
export type RejectInput = z.output<typeof rejectBody>;

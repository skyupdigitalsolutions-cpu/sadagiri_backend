import { z } from 'zod';
import { CARE_PLAN_STATUSES } from '@fc/contracts';
import { carePlanSchema } from '@fc/validation';
import { allOr, pageQueryShape } from '../../common/schemas';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = (key: string) => z.string().trim().regex(DAY, key).refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), key);

/** CarePlanUpsertRequest: the admin form's schema (packages/validation) plus the server-only checks. */
export const carePlanBody = carePlanSchema;
export const carePlanExtras = z.object({
  patientId: z.string().trim().uuid('patient.required'),
  startDate: day('required'),
  endDate: z
    .union([day('plan.endBeforeStart'), z.literal(''), z.null()])
    .optional()
    .transform((v) => v || null),
  /** PUT only (the detail page's "Mark completed"). */
  status: z.enum(CARE_PLAN_STATUSES, { message: 'VALIDATION_ERROR' }).optional(),
});
export type CarePlanInput = z.output<typeof carePlanBody>;
export type CarePlanExtras = z.output<typeof carePlanExtras>;

export const cloneBody = z.object({
  targetPatientId: z.string().trim().uuid('patient.required'),
  name: z.string().trim().min(3, 'plan.name').max(200, 'plan.name'),
});

export const carePlanListQuery = z.object({
  ...pageQueryShape,
  patientId: z.string().trim().uuid().optional().or(z.literal('').transform(() => undefined)),
  status: allOr(CARE_PLAN_STATUSES),
});
export type CarePlanListFilters = z.output<typeof carePlanListQuery>;

import { z } from 'zod';
import { VISIT_STATUSES } from '@fc/contracts';
import { allOr, pageQueryShape } from '../../common/schemas';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const validDay = (v: string) => DAY.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const day = (key: string) => z.string().trim().refine(validDay, key);
const uuid = (key: string) => z.string().trim().uuid(key);
/** Longest repeat: until at most 90 days after the first visit. */
export const MAX_REPEAT_DAYS = 90;
const DAY_MS = 86_400_000;

/** A date filter: "YYYY-MM-DD", or an ISO instant (its IST date is used). */
const dayOrInstant = z
  .string()
  .trim()
  .refine((v) => validDay(v) || !Number.isNaN(Date.parse(v)), 'INVALID_DATE_RANGE')
  .transform((v) => (validDay(v) ? v : new Date(new Date(Date.parse(v)).getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10)));

/** VisitCreateRequest. Times are IST wall-clock "HH:mm" on `date`. */
export const visitCreateBody = z
  .object({
    patientId: uuid('family.patient'),
    caretakerId: uuid('visit.caretaker'),
    date: day('required'),
    startTime: z.string().regex(TIME, 'visit.startTime'),
    endTime: z.string().regex(TIME, 'visit.endTime'),
    recurring: z
      .object({ frequency: z.enum(['daily', 'weekdays', 'weekly'], { message: 'VALIDATION_ERROR' }), until: day('visit.until') })
      .nullable()
      .optional()
      .transform((v) => v ?? null),
    notes: z
      .string()
      .trim()
      .max(500, 'maxLength')
      .optional()
      .transform((v) => v || null),
  })
  .superRefine((v, ctx) => {
    if (v.endTime <= v.startTime) ctx.addIssue({ code: 'custom', path: ['endTime'], message: 'visit.endTime' });
    if (v.recurring && validDay(v.date)) {
      const days = (Date.parse(`${v.recurring.until}T00:00:00Z`) - Date.parse(`${v.date}T00:00:00Z`)) / DAY_MS;
      if (days <= 0) ctx.addIssue({ code: 'custom', path: ['recurring', 'until'], message: 'visit.until' });
      else if (days > MAX_REPEAT_DAYS) ctx.addIssue({ code: 'custom', path: ['recurring', 'until'], message: 'visit.untilMax' });
    }
  });
export type VisitCreateInput = z.output<typeof visitCreateBody>;

/** Admin calendar: a date range (≤ 93 days), filters, and a large page (the scheduling grid loads a whole month). */
export const adminVisitQuery = z.object({
  from: dayOrInstant.optional(),
  to: dayOrInstant.optional(),
  status: allOr([...VISIT_STATUSES, 'delayed']),
  caretakerId: z.string().trim().uuid().optional().or(z.literal('').transform(() => undefined)),
  search: pageQueryShape.search,
  page: pageQueryShape.page,
  limit: z.coerce.number().int().min(1).max(2000).default(2000),
});
export type AdminVisitQuery = z.output<typeof adminVisitQuery>;

/** StaffVisitQuery. */
export const staffVisitQuery = z.object({
  scope: z.enum(['today', 'week', 'past']).default('today'),
  status: allOr(VISIT_STATUSES),
  q: z.string().trim().max(100, 'maxLength').default(''),
  page: pageQueryShape.page,
  limit: pageQueryShape.limit,
});
export type StaffVisitFilters = z.output<typeof staffVisitQuery>;

/** Family: their linked patient; upcoming|past, or a from/to range. */
export const familyVisitQuery = z.object({
  patientId: z.string().trim(),
  scope: z.enum(['upcoming', 'past']).optional(),
  from: dayOrInstant.optional(),
  to: dayOrInstant.optional(),
  sort: z.enum(['date:asc', 'date:desc']).optional(),
  page: pageQueryShape.page,
  limit: pageQueryShape.limit,
});
export type FamilyVisitFilters = z.output<typeof familyVisitQuery>;

export const calendarQuery = z.object({
  patientId: z.string().trim(),
  month: z.coerce.number().int().min(1).max(12),
  year: z.coerce.number().int().min(2000).max(2100),
});

export const overlapQuery = z
  .object({
    caretakerId: uuid('visit.caretaker'),
    date: day('required'),
    startTime: z.string().regex(TIME, 'visit.startTime'),
    endTime: z.string().regex(TIME, 'visit.endTime'),
  })
  .superRefine((v, ctx) => {
    if (v.endTime <= v.startTime) ctx.addIssue({ code: 'custom', path: ['endTime'], message: 'visit.endTime' });
  });

export const cancelBody = z.object({ reason: z.string({ message: 'required' }).trim().min(1, 'required').max(500, 'maxLength') });

/** CheckInRequest: when (the phone's clock; check-ins may be sent later from the offline queue) and where. */
export const checkInBody = z.object({
  at: z.string({ message: 'visit.checkInTime' }).datetime({ offset: true, message: 'visit.checkInTime' }).transform((v) => new Date(v)),
  location: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      accuracy: z.number().min(0).nullable().optional(),
    })
    .nullable()
    .optional()
    .transform((v) => v ?? null),
});
export type CheckInInput = z.output<typeof checkInBody>;

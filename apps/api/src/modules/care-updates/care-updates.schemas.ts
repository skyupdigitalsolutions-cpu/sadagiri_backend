import { z } from 'zod';
import { CARE_UPDATE_KINDS, MEAL_INTAKE, MOBILITY_ACTIVITIES, SEVERITIES, TASK_CATEGORIES } from '@fc/contracts';
import { checkCareUpdate, checkVitals, rejectUpdateSchema, type VitalsInput } from '@fc/validation';
import { AppError } from '../../common/errors';
import { allOr, pageQueryShape } from '../../common/schemas';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (v: string) => DAY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const day = z.string().trim().refine(validDay, 'INVALID_DATE_RANGE');
const instant = (key: string) =>
  z
    .string({ message: key })
    .trim()
    .refine((v) => !Number.isNaN(Date.parse(v)), key)
    .transform((v) => new Date(v));

/* ───────────── Queries ───────────── */

/** Stored statuses (CARE_UPDATE_STATUSES also has `draft`, which exists only on the phone). */
export const STORED_STATUSES = ['pending_approval', 'approved', 'rejected'] as const;
export type StoredStatus = (typeof STORED_STATUSES)[number];

/** GET /care-updates (admin, family). Family: status is ignored (always approved) and patientId must be theirs. */
export const careUpdateListQuery = z
  .object({
    page: pageQueryShape.page,
    limit: pageQueryShape.limit,
    sort: pageQueryShape.sort,
    patientId: z.string().trim().optional(),
    status: allOr(STORED_STATUSES),
    kind: allOr(CARE_UPDATE_KINDS),
    startDate: day.optional(),
    endDate: day.optional(),
    category: z
      .string()
      .trim()
      .optional()
      .transform((v) => (v ? v.split(',').map((c) => c.trim()).filter(Boolean) : []))
      .pipe(z.array(z.enum(TASK_CATEGORIES))),
  })
  .refine((q) => !q.startDate || !q.endDate || q.startDate <= q.endDate, { path: ['endDate'], message: 'INVALID_DATE_RANGE' });
export type CareUpdateListQuery = z.output<typeof careUpdateListQuery>;

/** GET /care-updates/mine (staff). */
export const mineQuery = z.object({ page: pageQueryShape.page, limit: pageQueryShape.limit, status: allOr(STORED_STATUSES), kind: allOr(CARE_UPDATE_KINDS) });
export type MineQuery = z.output<typeof mineQuery>;

/* ───────────── Submission ───────────── */

const vital = z.number({ message: 'VALIDATION_ERROR' }).finite().nullable().optional();
const vitalsShape = z.object({ temperatureF: vital, pulse: vital, systolic: vital, diastolic: vital, spo2: vital, bloodSugar: vital, weightKg: vital });

const contentShape = {
  tasks: z
    .array(
      z.object({
        taskId: z.string().trim().max(64, 'maxLength'),
        title: z.string().trim().min(1, 'required').max(500, 'maxLength'),
        category: z.enum(TASK_CATEGORIES, { message: 'VALIDATION_ERROR' }),
        done: z.boolean(),
      }),
    )
    .max(100, 'maxLength'),
  vitals: vitalsShape.default({}),
  nutrition: z
    .object({
      meals: z
        .array(
          z.object({
            meal: z.enum(['breakfast', 'lunch', 'snack', 'dinner'], { message: 'VALIDATION_ERROR' }),
            intake: z.enum(MEAL_INTAKE, { message: 'VALIDATION_ERROR' }).nullable(),
            note: z.string().trim().max(500, 'maxLength').optional(),
          }),
        )
        .max(4, 'maxLength'),
      waterGlasses: z.number().int().min(0).max(40),
    })
    .default({ meals: [], waterGlasses: 0 }),
  mobility: z
    .object({ activities: z.array(z.enum(MOBILITY_ACTIVITIES, { message: 'VALIDATION_ERROR' })).max(MOBILITY_ACTIVITIES.length), note: z.string().trim().max(1000, 'maxLength').optional() })
    .default({ activities: [] }),
  notes: z.string().trim().max(5000, 'update.notesLong').default(''),
  photoIds: z.array(z.string().trim().max(64)).max(20, 'update.photos').default([]),
  concern: z
    .object({ severity: z.enum(SEVERITIES, { message: 'emergency.severity' }), description: z.string().trim().max(2000, 'update.concernLong') })
    .nullable()
    .default(null),
  checkInAt: instant('visit.checkInTime').nullable().default(null),
  checkOutAt: instant('visit.checkInTime'),
  clientUpdatedAt: instant('VALIDATION_ERROR'),
};

export const careUpdateSubmitBody = z.object({ visitId: z.string().trim().max(64), ...contentShape });
export const careUpdateResubmitBody = z.object({ ...contentShape, baseVersion: z.number().int().min(1) });
export type CareUpdateContent = z.output<z.ZodObject<typeof contentShape>>;
export type CareUpdateSubmitInput = z.output<typeof careUpdateSubmitBody>;
export type CareUpdateResubmitInput = z.output<typeof careUpdateResubmitBody>;

/* ───────────── One task on its own (ADR 0017) ───────────── */

export const MAX_TASK_PHOTOS = 3;
const taskContentShape = {
  photoIds: z.array(z.string().trim().max(64)).max(MAX_TASK_PHOTOS, 'update.taskPhotos').default([]),
  note: z.string().trim().max(500, 'update.taskNoteLong').default(''),
  completedAt: instant('update.taskTime'),
  clientUpdatedAt: instant('VALIDATION_ERROR'),
};
export const taskSubmitBody = z.object({ visitId: z.string().trim().max(64), taskId: z.string().trim().max(64), ...taskContentShape });
export const taskResubmitBody = z.object({ ...taskContentShape, baseVersion: z.number().int().min(1) });
export type TaskSubmitInput = z.output<typeof taskSubmitBody>;
export type TaskResubmitInput = z.output<typeof taskResubmitBody>;

/** Columns are SMALLINT (whole numbers) or one decimal; the DB CHECK on weight starts at 1 kg. */
const WHOLE = ['pulse', 'systolic', 'diastolic', 'spo2', 'bloodSugar'] as const;
const MIN_WEIGHT_KG = 1;

/**
 * The shared form rules (packages/validation checkCareUpdate + checkVitals, nurse-required vitals), then the
 * column rules. Field errors use the form's section names (tasks, notes, photos, concern) and vitals.<field>.
 */
export function checkContent(c: CareUpdateContent, nurse: boolean): void {
  const fieldErrors: Record<string, string> = {};
  const section = checkCareUpdate({
    tasksDone: c.tasks.filter((t) => t.done).length,
    notes: c.notes,
    photos: c.photoIds.length,
    concernOn: c.concern !== null,
    concernText: c.concern?.description ?? '',
  });
  for (const [k, v] of Object.entries(section)) if (v) fieldErrors[k === 'photos' ? 'photoIds' : k] = v;

  const asText: VitalsInput = {};
  for (const [k, v] of Object.entries(c.vitals) as Array<[keyof VitalsInput, number | null | undefined]>) if (v !== null && v !== undefined) asText[k] = String(v);
  const vitals: Record<string, string> = { ...checkVitals(asText, nurse) };
  for (const k of WHOLE) {
    const v = c.vitals[k];
    if (!vitals[k] && v !== null && v !== undefined && !Number.isInteger(v)) vitals[k] = k === 'bloodSugar' ? 'vitals.sugar' : `vitals.${k}`;
  }
  if (!vitals.weightKg && c.vitals.weightKg !== null && c.vitals.weightKg !== undefined && c.vitals.weightKg < MIN_WEIGHT_KG) vitals.weightKg = 'vitals.weight';
  for (const [k, v] of Object.entries(vitals)) fieldErrors[`vitals.${k}`] = v;

  if (c.checkInAt && c.checkInAt.getTime() > c.checkOutAt.getTime()) fieldErrors.checkOutAt = 'visit.checkInTime';
  if (new Set(c.photoIds).size !== c.photoIds.length) fieldErrors.photoIds = 'update.photoMissing';
  if (Object.keys(fieldErrors).length) throw new AppError('VALIDATION_ERROR', 'The care update has problems', { fieldErrors });
}

/* ───────────── Review ───────────── */

/** RejectRequest: category and a reason of 10–1000 characters (packages/validation rejectUpdateSchema). */
export const rejectBody = rejectUpdateSchema;
export type RejectInput = z.output<typeof rejectBody>;

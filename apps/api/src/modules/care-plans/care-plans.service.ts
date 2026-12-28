import type { CarePlan, Pagination } from '@fc/contracts';
import { getDb } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, isUniqueViolation, notFound } from '../../common/errors';
import { pagination } from '../../common/http';
import { sortOf } from '../../common/schemas';
import { istDate, isoDay } from '../../common/utils/ist';
import type { Prisma } from '../../generated/prisma/client';
import { carePlansRepository as repo, taskRows, type CarePlanSortField } from './care-plans.repository';
import type { CarePlanExtras, CarePlanInput, CarePlanListFilters } from './care-plans.schemas';
import { toCarePlan } from './care-plans.serializer';

const SORTS: readonly CarePlanSortField[] = ['name', 'patient', 'tasks', 'status', 'start', 'updated'];

const duplicateName = () => new AppError('DUPLICATE_NAME', 'This patient already has a care plan with this name', { fieldErrors: { name: 'carePlan.duplicateName' } });
const patientMissing = () => new AppError('VALIDATION_ERROR', 'Choose a patient', { fieldErrors: { patientId: 'patient.required' } });
const asDate = (day: string) => new Date(`${day}T00:00:00Z`);

/** A lost race on the (patient, lower(name)) unique index → the same error as the pre-check. */
async function guardName<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (isUniqueViolation(err)) throw duplicateName();
    throw err;
  }
}

async function load(id: string): Promise<CarePlan> {
  const row = await repo.find(getDb(), id);
  if (!row) throw notFound();
  return toCarePlan(row);
}

export const carePlansService = {
  async list(f: CarePlanListFilters): Promise<{ items: CarePlan[]; pagination: Pagination }> {
    const sort = sortOf(f.sort, SORTS, { field: 'updated', dir: 'desc' });
    const { rows, total } = await repo.list(getDb(), { search: f.search, ...(f.patientId ? { patientId: f.patientId } : {}), ...(f.status ? { status: f.status } : {}) }, sort, f.page, f.limit);
    return { items: rows.map(toCarePlan), pagination: pagination(f.page, f.limit, total) };
  },

  get: load,

  /**
   * New plans are active (admin-web's mock). A patient may have several plans; the patient list and
   * picker show who has no active plan (`hasActivePlan`, `hasCarePlan=without`).
   */
  async create(auth: AuthContext, input: CarePlanInput, extras: CarePlanExtras, meta: RequestMeta): Promise<CarePlan> {
    if (extras.startDate < isoDay(istDate())) throw new AppError('VALIDATION_ERROR', 'The start date is in the past', { fieldErrors: { startDate: 'plan.startPast' } });
    const db = getDb();
    const patient = await repo.findPatient(db, extras.patientId);
    if (!patient) throw patientMissing();
    if (await repo.nameTaken(db, patient.id, input.name)) throw duplicateName();

    const id = await guardName(() =>
      db.$transaction(async (tx) => {
        const plan = await tx.carePlan.create({
          data: {
            patientId: patient.id,
            name: input.name,
            description: input.description,
            status: 'active',
            startDate: asDate(extras.startDate),
            endDate: extras.endDate ? asDate(extras.endDate) : null,
            doctorInstructions: input.doctorInstructions?.trim() || null,
            createdById: auth.userId,
            tasks: { create: taskRows(input.tasks) },
          },
          select: { id: true },
        });
        await writeAudit(tx, { action: 'create', resource: 'care_plan', resourceId: plan.id, resourceLabel: input.name, performedById: auth.userId, changes: { patientId: patient.id, tasks: input.tasks.length } }, meta);
        return plan.id;
      }),
    );
    return load(id);
  },

  /**
   * Replaces the fields and the whole task list. Care update tasks keep their own copy of the title and
   * category; their link to a deleted plan task becomes NULL (ON DELETE SET NULL). The patient of a plan
   * does not change (clone it instead).
   */
  async update(auth: AuthContext, id: string, input: CarePlanInput, extras: CarePlanExtras, meta: RequestMeta): Promise<CarePlan> {
    const db = getDb();
    const before = await repo.find(db, id);
    if (!before) throw notFound();
    if (await repo.nameTaken(db, before.patient.id, input.name, id)) throw duplicateName();

    await guardName(() =>
      db.$transaction(async (tx) => {
        await tx.carePlanTask.deleteMany({ where: { carePlanId: id } });
        await tx.carePlan.update({
          where: { id },
          data: {
            name: input.name,
            description: input.description,
            startDate: asDate(extras.startDate),
            endDate: extras.endDate ? asDate(extras.endDate) : null,
            doctorInstructions: input.doctorInstructions?.trim() || null,
            ...(extras.status ? { status: extras.status } : {}),
            tasks: { create: taskRows(input.tasks) },
          },
          select: { id: true },
        });
        const changes: Record<string, Prisma.InputJsonValue> = { tasks: { from: before.tasks.length, to: input.tasks.length } };
        if (before.name !== input.name) changes.name = { from: before.name, to: input.name };
        if (extras.status && extras.status !== before.status) changes.status = { from: before.status, to: extras.status };
        await writeAudit(tx, { action: extras.status && extras.status !== before.status ? 'status_change' : 'update', resource: 'care_plan', resourceId: id, resourceLabel: input.name, performedById: auth.userId, changes }, meta);
      }),
    );
    return load(id);
  },

  /** Copies the plan and its tasks to another patient as a draft (admin-web's mock), keeping the dates. */
  async clone(auth: AuthContext, id: string, body: { targetPatientId: string; name: string }, meta: RequestMeta): Promise<CarePlan> {
    const db = getDb();
    const src = await repo.find(db, id);
    if (!src) throw notFound();
    const target = await repo.findPatient(db, body.targetPatientId);
    if (!target) throw notFound();
    if (await repo.nameTaken(db, target.id, body.name)) throw duplicateName();

    const newId = await guardName(() =>
      db.$transaction(async (tx) => {
        const plan = await tx.carePlan.create({
          data: {
            patientId: target.id,
            name: body.name,
            description: src.description,
            status: 'draft',
            startDate: src.startDate,
            endDate: src.endDate,
            doctorInstructions: src.doctorInstructions,
            createdById: auth.userId,
            clonedFromId: src.id,
            tasks: { create: taskRows(src.tasks.map((t) => ({ ...t, instructions: t.instructions ?? undefined }))) },
          },
          select: { id: true },
        });
        await writeAudit(tx, { action: 'create', resource: 'care_plan', resourceId: plan.id, resourceLabel: body.name, performedById: auth.userId, changes: { patientId: target.id, clonedFromId: src.id, status: 'draft' } }, meta);
        return plan.id;
      }),
    );
    return load(newId);
  },
};

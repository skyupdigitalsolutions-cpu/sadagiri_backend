import type { CarePlan, CareTask } from '@fc/contracts';
import type { CarePlanRow } from './care-plans.repository';

export function toCareTask(t: CarePlanRow['tasks'][number]): CareTask {
  return {
    _id: t.id,
    title: t.title,
    category: t.category,
    frequency: t.frequency,
    ...(t.instructions ? { instructions: t.instructions } : {}),
    required: t.required,
  };
}

/** care_plans row → CarePlan (dates as ISO midnight UTC, like every DATE column). */
export function toCarePlan(row: CarePlanRow): CarePlan {
  return {
    _id: row.id,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    patient: { _id: row.patient.id, name: row.patient.name },
    status: row.status,
    startDate: row.startDate.toISOString(),
    endDate: row.endDate?.toISOString() ?? null,
    ...(row.doctorInstructions ? { doctorInstructions: row.doctorInstructions } : {}),
    tasks: row.tasks.map(toCareTask),
    createdBy: row.createdBy ? { _id: row.createdBy.id, name: row.createdBy.name } : { _id: '', name: '' },
    updatedAt: row.updatedAt.toISOString(),
  };
}

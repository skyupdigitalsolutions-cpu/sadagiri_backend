import type { CareTask, Ref } from '@fc/contracts';
import type { Db, Tx } from '../../config/database';
import { toCareTask } from '../care-plans/care-plans.serializer';
import { visitsRepository as repo } from './visits.repository';

type Client = Db | Tx;
type PlanTask = Parameters<typeof toCareTask>[0];

/** Monday of the visit's week (weeks run Monday–Sunday), as a DATE value. */
export function mondayOf(date: Date): Date {
  const back = (date.getUTCDay() + 6) % 7;
  return new Date(date.getTime() - back * 86_400_000);
}

/**
 * Which plan tasks belong on this visit: every_visit always; daily only on the patient's first visit of the
 * day; weekly only on the first visit of the week; as_needed always offered but never required.
 */
export function applicableTasks(tasks: readonly PlanTask[], position: { firstOfDay: boolean; firstOfWeek: boolean }): CareTask[] {
  return tasks
    .filter((t) => t.frequency === 'every_visit' || t.frequency === 'as_needed' || (t.frequency === 'daily' && position.firstOfDay) || (t.frequency === 'weekly' && position.firstOfWeek))
    .map((t) => toCareTask(t.frequency === 'as_needed' ? { ...t, required: false } : t));
}

interface VisitKey {
  id: string;
  patientId: string;
  date: Date;
  startTime: Date;
}

/** Where the visit falls among the patient's visits that count (not cancelled or missed). */
async function positionOf(db: Client, v: VisitKey) {
  const others = await repo.patientVisitsBetween(db, v.patientId, mondayOf(v.date), v.date);
  const before = (o: { id: string; date: Date; startTime: Date }) =>
    o.id !== v.id &&
    (o.date.getTime() < v.date.getTime() ||
      (o.date.getTime() === v.date.getTime() && (o.startTime.getTime() < v.startTime.getTime() || (o.startTime.getTime() === v.startTime.getTime() && o.id < v.id))));
  const earlier = others.filter(before);
  return { firstOfDay: !earlier.some((o) => o.date.getTime() === v.date.getTime()), firstOfWeek: earlier.length === 0 };
}

/** Tasks from the patient's active plan(s) on that day, filtered by frequency; the plan is the latest one. */
export async function tasksForVisit(db: Client, v: VisitKey): Promise<{ tasks: CareTask[]; carePlan: Ref | null }> {
  const plans = await repo.activePlansOn(db, [v.patientId], v.date);
  if (!plans.length) return { tasks: [], carePlan: null };
  const position = await positionOf(db, v);
  const latest = plans[plans.length - 1]!;
  return { tasks: applicableTasks(plans.flatMap((p) => p.tasks), position), carePlan: { _id: latest.id, name: latest.name } };
}

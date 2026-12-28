import type { Db, Tx } from '../../config/database';
import type { Sort } from '../../common/schemas';
import type { Prisma } from '../../generated/prisma/client';
import type { CarePlanStatus, TaskCategory, TaskFrequency } from '../../generated/prisma/enums';

type Client = Db | Tx;

export const carePlanSelect = {
  id: true,
  name: true,
  description: true,
  status: true,
  startDate: true,
  endDate: true,
  doctorInstructions: true,
  updatedAt: true,
  patient: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
  tasks: {
    orderBy: { sortOrder: 'asc' },
    select: { id: true, title: true, category: true, frequency: true, instructions: true, required: true },
  },
} as const satisfies Prisma.CarePlanSelect;
export type CarePlanRow = Prisma.CarePlanGetPayload<{ select: typeof carePlanSelect }>;

export type CarePlanSortField = 'name' | 'patient' | 'tasks' | 'status' | 'start' | 'updated';

export interface TaskInput {
  title: string;
  category: TaskCategory;
  frequency: TaskFrequency;
  required: boolean;
  instructions?: string | undefined;
}

/** Tasks in the order given (sort_order = position in the list). */
export const taskRows = (tasks: readonly TaskInput[]) =>
  tasks.map((t, i) => ({ title: t.title, category: t.category, frequency: t.frequency, required: t.required, instructions: t.instructions?.trim() || null, sortOrder: i }));

export const carePlansRepository = {
  async list(db: Client, f: { search: string; patientId?: string; status?: CarePlanStatus }, sort: Sort<CarePlanSortField>, page: number, limit: number) {
    const where: Prisma.CarePlanWhereInput = {
      ...(f.patientId ? { patientId: f.patientId } : {}),
      ...(f.status ? { status: f.status } : {}),
      ...(f.search
        ? { OR: [{ name: { contains: f.search, mode: 'insensitive' } }, { patient: { name: { contains: f.search, mode: 'insensitive' } } }] }
        : {}),
    };
    const by: Record<CarePlanSortField, Prisma.CarePlanOrderByWithRelationInput> = {
      name: { name: sort.dir },
      patient: { patient: { name: sort.dir } },
      tasks: { tasks: { _count: sort.dir } },
      status: { status: sort.dir },
      start: { startDate: sort.dir },
      updated: { updatedAt: sort.dir },
    };
    const [rows, total] = await Promise.all([
      db.carePlan.findMany({ where, orderBy: [by[sort.field], { id: 'asc' }], skip: (page - 1) * limit, take: limit, select: carePlanSelect }),
      db.carePlan.count({ where }),
    ]);
    return { rows, total };
  },

  find(db: Client, id: string) {
    return db.carePlan.findUnique({ where: { id }, select: carePlanSelect });
  },

  findPatient(db: Client, id: string) {
    return db.patient.findUnique({ where: { id }, select: { id: true, name: true } });
  },

  /** Case-insensitive: the unique index is on (patient_id, lower(name)). */
  nameTaken(db: Client, patientId: string, name: string, exceptId?: string) {
    return db.carePlan
      .count({ where: { patientId, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { NOT: { id: exceptId } } : {}) } })
      .then((n) => n > 0);
  },
};

import { vi } from 'vitest';
import type { Readable } from 'node:stream';
import type { FileStorage, SignOptions, StoredFileRef } from '../../src/infra/storage/storage';

/* ───────────── Ids ───────────── */
export const PATIENT = '11111111-1111-4111-8111-111111111111';
export const OTHER_PATIENT = '11111111-1111-4111-8111-222222222222';
export const STAFF = '22222222-2222-4222-8222-222222222222';
export const OTHER_STAFF = '22222222-2222-4222-8222-333333333333';
export const FAMILY = '33333333-3333-4333-8333-333333333333';
export const OTHER_FAMILY = '33333333-3333-4333-8333-444444444444';
export const VISIT = '44444444-4444-4444-8444-444444444444';
export const ADMIN = '66666666-6666-4666-8666-666666666666';
export const ADMIN_QUIET = '77777777-7777-4777-8777-777777777777';
export const DOCTOR = '88888888-8888-4888-8888-000000000001';
export const TASK_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
export const TASK_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
export const UPLOAD_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
export const UPLOAD_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
export const CU = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';

export const D = (day: string) => new Date(`${day}T00:00:00Z`);
export const T = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00Z`);
export const dec = (n: number) => ({ toNumber: () => n });
export const api = (path: string) => `/api/v1${path}`;

/* ───────────── Rows ───────────── */
export const fileRef = (id: string) => ({ id, storageKey: `care_update_photo/${id}.jpg`, mimeType: 'image/jpeg', fileName: `${id}.jpg` });

/** A care update as careUpdateSelect returns it. */
export function careUpdateRow(over: Record<string, unknown> = {}) {
  return {
    id: CU,
    patientId: PATIENT,
    caretakerId: STAFF,
    visitId: VISIT,
    kind: 'visit' as 'visit' | 'task',
    planTaskId: null as string | null,
    completedAt: null as Date | null,
    withdrawnAt: null as Date | null,
    visitDate: D('2026-12-24'),
    checkInAt: new Date('2026-12-24T03:30:00Z'),
    checkOutAt: new Date('2026-12-24T04:25:00Z'),
    withinRadius: true,
    temperatureF: dec(98.6),
    bpSystolic: 130,
    bpDiastolic: 85,
    pulse: 72,
    spo2: 97,
    weightKg: null,
    bloodSugar: 140,
    nutrition: { meals: [{ meal: 'breakfast', intake: 'most' }], waterGlasses: 4 },
    mobility: { activities: ['walk_indoor'] },
    notes: 'Ate well, walked in the corridor.',
    status: 'pending_approval',
    reviewedAt: null,
    rejectionReason: null,
    rejectionCategory: null,
    clientUpdatedAt: new Date('2026-12-24T04:24:00Z'),
    submittedAt: new Date('2026-12-24T04:25:00Z'),
    version: 1,
    updatedAt: new Date('2026-12-24T04:25:00Z'),
    patient: { id: PATIENT, name: 'Lakshmi Devi' },
    caretaker: { id: STAFF, name: 'Asha Nair', role: 'caretaker' },
    reviewedBy: null,
    visit: { id: VISIT, date: D('2026-12-24'), startTime: T('09:00'), endTime: T('10:00') },
    tasks: [
      { id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1', carePlanTaskId: TASK_A, title: 'Give metformin 500 mg', category: 'medication', done: true, note: null },
      { id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2', carePlanTaskId: TASK_B, title: 'Check blood sugar', category: 'vitals', done: false, note: null },
    ],
    concerns: [] as Array<{ severity: string; description: string }>,
    photos: [{ caption: null, upload: fileRef(UPLOAD_1) }],
    ...over,
  };
}
export type CareUpdateFixture = ReturnType<typeof careUpdateRow>;

export const REJECT_REASON = 'Blood pressure looks copied from yesterday, please re-check';
export const rejected = (over: Record<string, unknown> = {}) =>
  careUpdateRow({
    status: 'rejected',
    reviewedAt: new Date('2026-12-24T05:00:00Z'),
    reviewedBy: { id: ADMIN, name: 'Kavya Admin' },
    rejectionReason: REJECT_REASON,
    rejectionCategory: 'incorrect_information',
    ...over,
  });
export const approved = (over: Record<string, unknown> = {}) => careUpdateRow({ status: 'approved', reviewedAt: new Date('2026-12-24T05:00:00Z'), reviewedBy: { id: ADMIN, name: 'Kavya Admin' }, ...over });

/** The caller's own visit (repo.ownVisit). */
export function submitVisitRow(over: Record<string, unknown> = {}) {
  return {
    id: VISIT,
    patientId: PATIENT,
    caretakerId: STAFF,
    date: D('2026-12-24'),
    startTime: T('09:00'),
    endTime: T('10:00'),
    status: 'in_progress',
    checkInAt: new Date('2026-12-24T03:30:00Z'),
    checkOutAt: null,
    withinRadius: true,
    patient: { id: PATIENT, name: 'Lakshmi Devi' },
    caretaker: { id: STAFF, name: 'Asha Nair' },
    ...over,
  };
}

/**
 * The visit's care plan as tasksForVisit reads it: TASK_A every visit, TASK_B daily (this is the patient's first
 * visit of the day, so both apply). Pass the fake db; `tasks` overrides the plan's tasks.
 */
export function servePlan(db: { carePlan: { findMany: { mockResolvedValue: (v: unknown) => unknown } }; visit: { findMany: { mockResolvedValue: (v: unknown) => unknown } } }, tasks?: Array<{ id: string; frequency: string }>) {
  const all = tasks ?? [
    { id: TASK_A, frequency: 'every_visit' },
    { id: TASK_B, frequency: 'daily' },
  ];
  db.carePlan.findMany.mockResolvedValue([
    { id: 'abababab-abab-4bab-8bab-abababababab', name: 'Daily care', patientId: PATIENT, tasks: all.map((t, i) => ({ id: t.id, title: `Task ${i + 1}`, category: 'medication', frequency: t.frequency, instructions: null, required: true })) },
  ]);
  db.visit.findMany.mockResolvedValue([]);
}

/** The row repo.lock reads after SELECT … FOR UPDATE. */
export function lockedRow(over: Record<string, unknown> = {}) {
  return {
    id: CU,
    status: 'pending_approval',
    version: 1,
    kind: 'visit',
    planTaskId: null as string | null,
    withdrawnAt: null as Date | null,
    patientId: PATIENT,
    caretakerId: STAFF,
    visitId: VISIT,
    visitDate: D('2026-12-24'),
    reviewedAt: null,
    clientUpdatedAt: new Date('2026-12-24T04:24:00Z'),
    patient: { id: PATIENT, name: 'Lakshmi Devi' },
    caretaker: { id: STAFF, name: 'Asha Nair' },
    photos: [{ uploadId: UPLOAD_1 }],
    tasks: [{ title: 'Give metformin 500 mg' }],
    concerns: [] as Array<{ severity: string; description: string }>,
    ...over,
  };
}

/** A valid CareUpdateSubmitRequest. */
export function submitBody(over: Record<string, unknown> = {}) {
  return {
    visitId: VISIT,
    tasks: [
      { taskId: TASK_A, title: 'edited on phone', category: 'personal_care', done: true },
      { taskId: TASK_B, title: 'Check blood sugar', category: 'vitals', done: false },
    ],
    vitals: { temperatureF: 98.6, pulse: 72, systolic: 130, diastolic: 85, spo2: 97, bloodSugar: 140, weightKg: null },
    nutrition: { meals: [{ meal: 'breakfast', intake: 'most' }], waterGlasses: 4 },
    mobility: { activities: ['walk_indoor'] },
    notes: 'Ate well, walked in the corridor.',
    photoIds: [UPLOAD_1],
    concern: null,
    checkInAt: '2026-12-24T03:30:00.000Z',
    checkOutAt: '2026-12-24T04:25:00.000Z',
    clientUpdatedAt: '2026-12-24T04:24:00.000Z',
    ...over,
  };
}

/* ───────────── Storage that records what was signed ───────────── */
export class RecordingStorage implements FileStorage {
  readonly driver = 'recording';
  readonly signed: string[] = [];
  async put(): Promise<void> {}
  async read(): Promise<{ stream: Readable; size: number }> {
    throw new Error('not used');
  }
  async remove(): Promise<void> {}
  async signedUrl(file: StoredFileRef, opts: SignOptions) {
    this.signed.push(file.id);
    return { url: `http://localhost:3000/files/signed-${file.id}?d=${opts.disposition}`, expiresIn: 300 };
  }
}

/* ───────────── A tiny Prisma "where" evaluator for the fake DB ───────────── */
/** Family links (familyUserId → patientId, active). */
export type Links = Array<{ familyUserId: string; patientId: string; status: 'active' | 'removed' }>;

type Where = Record<string, unknown>;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !(v instanceof Date);

function scalar(value: unknown, cond: unknown): boolean {
  if (!isObj(cond)) return cond instanceof Date ? value instanceof Date && value.getTime() === cond.getTime() : value === cond;
  for (const [op, arg] of Object.entries(cond)) {
    const v = value instanceof Date ? value.getTime() : value;
    const a = arg instanceof Date ? arg.getTime() : arg;
    if (op === 'not' && v === a) return false;
    if (op === 'in' && !(a as unknown[]).includes(v)) return false;
    if (op === 'notIn' && (a as unknown[]).includes(v)) return false;
    if (op === 'gte' && !((v as number) >= (a as number))) return false;
    if (op === 'lte' && !((v as number) <= (a as number))) return false;
    if (op === 'gt' && !((v as number) > (a as number))) return false;
    if (op === 'lt' && !((v as number) < (a as number))) return false;
  }
  return true;
}

/** Any row with a patientId (care updates, prescriptions, medical records). */
export type GatedRow = { patientId: string; tasks?: Array<Record<string, unknown>> } & Record<string, unknown>;

/**
 * Evaluates the subset of Prisma filters the family-facing queries use: AND/OR/NOT, equality, not/in/gte/lte,
 * `patient: { familyLinks: { some: { familyUserId, status } } }` and `tasks: { some: { done, category } }`.
 * Unknown keys throw, so a new filter shape cannot silently pass.
 */
export function matches(row: GatedRow, where: Where | undefined, links: Links): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (key === 'AND') {
      if (!(cond as Where[]).every((w) => matches(row, w, links))) return false;
    } else if (key === 'OR') {
      if (!(cond as Where[]).some((w) => matches(row, w, links))) return false;
    } else if (key === 'NOT') {
      if (matches(row, cond as Where, links)) return false;
    } else if (key === 'patient') {
      const some = ((cond as Where).familyLinks as { some: { familyUserId: string; status: string } }).some;
      if (!links.some((l) => l.patientId === row.patientId && l.familyUserId === some.familyUserId && l.status === some.status)) return false;
    } else if (key === 'tasks') {
      const some = (cond as { some: Where }).some;
      if (!(row.tasks ?? []).some((t) => Object.entries(some).every(([k, c]) => scalar(t[k], c)))) return false;
    } else if (key in row) {
      if (!scalar(row[key], cond)) return false;
    } else {
      throw new Error(`fake where: unsupported key ${key}`);
    }
  }
  return true;
}

/** Points a model's findFirst/findMany/count at an in-memory table, filtered by the real where. */
export function serveTable(model: { findFirst: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn> }, table: GatedRow[], links: Links): void {
  const filter = (where: Where | undefined) => table.filter((r) => matches(r, where, links));
  model.findFirst.mockImplementation(async (args: { where?: Where }) => filter(args?.where)[0] ?? null);
  model.findMany.mockImplementation(async (args: { where?: Where; skip?: number; take?: number }) => filter(args?.where).slice(args?.skip ?? 0, (args?.skip ?? 0) + (args?.take ?? 1000)));
  model.count.mockImplementation(async (args: { where?: Where }) => filter(args?.where).length);
}

/** Care updates through the same evaluator. */
export const serveCareUpdates = (model: Parameters<typeof serveTable>[0], table: CareUpdateFixture[], links: Links) => serveTable(model, table as unknown as GatedRow[], links);

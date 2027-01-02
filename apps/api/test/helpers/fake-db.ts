import { vi, type Mock } from 'vitest';

/**
 * A stand-in for the Prisma client in service tests (no database). Every model method is a vi.fn with a
 * harmless default; `$transaction(fn)` runs `fn` with this same object, so assertions can use `fakeDb`
 * for both. Tests set return values per case; `resetFakeDb()` (in beforeEach) restores the defaults.
 */
type AnyFn = (...args: never[]) => unknown;
type ModelMock = Record<'findMany' | 'findFirst' | 'findUnique' | 'findUniqueOrThrow' | 'count' | 'create' | 'createMany' | 'createManyAndReturn' | 'update' | 'updateMany' | 'deleteMany' | 'upsert' | 'groupBy' | 'aggregate', Mock<AnyFn>>;

const MODELS = [
  'user',
  'patient',
  'familyLink',
  'patientAssignment',
  'notification',
  'deviceToken',
  'session',
  'outboxEvent',
  'visit',
  'careUpdate',
  'carePlan',
  'carePlanTask',
  'setting',
  'alert',
  'auditLog',
  'upload',
  'careUpdateTask',
  'careUpdatePhoto',
  'careUpdateConcern',
  'approvalRecord',
  'alertEvent',
  'conversationParticipant',
  'idempotencyKey',
  'prescription',
  'medicalRecord',
  'doctorVisitRecord',
  'conversation',
  'message',
  'caretakerLoginLocation',
  'loginLocationCheck',
] as const;
type ModelName = (typeof MODELS)[number];

export type FakeDb = Record<ModelName, ModelMock> & { $transaction: Mock<AnyFn>; $queryRaw: Mock<AnyFn>; $executeRaw: Mock<AnyFn> };

function model(): ModelMock {
  return {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    createManyAndReturn: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
    upsert: vi.fn(),
    groupBy: vi.fn(),
    aggregate: vi.fn(),
  };
}

export const fakeDb = Object.fromEntries(MODELS.map((m) => [m, model()])) as unknown as FakeDb;
fakeDb.$transaction = vi.fn();
fakeDb.$queryRaw = vi.fn();
fakeDb.$executeRaw = vi.fn();

let seq = 0;
export function resetFakeDb(): void {
  for (const name of MODELS) {
    const m = fakeDb[name];
    for (const fn of Object.values(m)) fn.mockReset();
    m.findMany.mockResolvedValue([]);
    m.findFirst.mockResolvedValue(null);
    m.findUnique.mockResolvedValue(null);
    m.count.mockResolvedValue(0);
    m.updateMany.mockResolvedValue({ count: 1 });
    m.deleteMany.mockResolvedValue({ count: 0 });
    m.createMany.mockResolvedValue({ count: 1 });
    m.createManyAndReturn.mockResolvedValue([]);
    m.groupBy.mockResolvedValue([]);
    m.aggregate.mockResolvedValue({ _sum: {} });
    m.create.mockImplementation(async (args: { data?: Record<string, unknown> }) => ({ id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, createdAt: new Date('2026-12-24T10:00:00Z'), ...(args?.data ?? {}) }));
    m.update.mockImplementation(async (args: { data?: Record<string, unknown> }) => ({ ...(args?.data ?? {}) }));
  }
  fakeDb.$transaction.mockReset();
  fakeDb.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === 'function' ? (arg as (tx: FakeDb) => unknown)(fakeDb) : Promise.all(arg as unknown[])));
  fakeDb.$queryRaw.mockReset();
  fakeDb.$executeRaw.mockReset();
  fakeDb.$executeRaw.mockResolvedValue(1);
  fakeDb.$queryRaw.mockResolvedValue([]);
}
resetFakeDb();

/** Outbox rows written in this test, as [event name, payload]. */
export function outboxEvents(): Array<[string, { to: string[]; data: Record<string, unknown>; then?: string }]> {
  return fakeDb.outboxEvent.create.mock.calls.map((c) => {
    const data = (c[0] as unknown as { data: { eventType: string; payload: { to: string[]; data: Record<string, unknown>; then?: string } } }).data;
    return [data.eventType, data.payload];
  });
}

/** Notification rows created in this test. */
export function notifications(): Array<Record<string, unknown>> {
  return fakeDb.notification.create.mock.calls.map((c) => (c[0] as unknown as { data: Record<string, unknown> }).data);
}

export const uniqueViolation = async () => {
  const { Prisma } = await import('../../src/generated/prisma/client');
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
};

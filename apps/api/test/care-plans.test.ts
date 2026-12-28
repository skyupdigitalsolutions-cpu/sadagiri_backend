import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';

const writeAudit = vi.hoisted(() => vi.fn());
vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});
vi.mock('../src/common/audit', () => ({ writeAudit }));

const { fakeDb, resetFakeDb, uniqueViolation } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const { signAccessToken } = await import('../src/modules/auth/tokens');

const { app } = createApp();
const ME = '99999999-9999-4999-8999-999999999999';
const PATIENT = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const PLAN = '33333333-3333-4333-8333-333333333333';
const api = (path: string) => `/api/v1${path}`;
async function as(role: UserRole) {
  return `Bearer ${await signAccessToken({ userId: ME, role, sessionId: '88888888-8888-4888-8888-888888888888' })}`;
}
const call = <T>(fn: { mock: { calls: unknown[][] } }, i = 0) => fn.mock.calls[i]![0] as T;

const task = (over: Record<string, unknown> = {}) => ({ title: 'Check blood pressure', category: 'vitals', frequency: 'every_visit', required: true, ...over });
const body = (over: Record<string, unknown> = {}) => ({
  name: 'Diabetes care',
  description: 'Daily diabetes management and mobility support',
  patientId: PATIENT,
  startDate: '2026-12-24',
  endDate: '2027-03-31',
  doctorInstructions: 'Sugar before breakfast',
  tasks: [task(), task({ title: 'Assist with a short walk', category: 'mobility', frequency: 'daily', required: false, instructions: 'Only if steady' })],
  ...over,
});
const planRow = (over: Record<string, unknown> = {}) => ({
  id: PLAN,
  name: 'Diabetes care',
  description: 'Daily diabetes management and mobility support',
  status: 'active',
  startDate: new Date('2026-12-24T00:00:00Z'),
  endDate: null,
  doctorInstructions: null,
  updatedAt: new Date('2026-12-24T05:00:00Z'),
  patient: { id: PATIENT, name: 'Lakshmi Devi' },
  createdBy: { id: ME, name: 'Admin' },
  tasks: [{ id: 't1', title: 'Check blood pressure', category: 'vitals', frequency: 'every_visit', instructions: null, required: true }],
  ...over,
});

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-24T03:00:00Z'));
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  vi.clearAllMocks();
  resetFakeDb();
});

describe('POST /care-plans', () => {
  it('creates an active plan with ordered tasks and an audit row', async () => {
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT, name: 'Lakshmi Devi' });
    fakeDb.carePlan.create.mockResolvedValue({ id: PLAN });
    fakeDb.carePlan.findUnique.mockResolvedValue(planRow());
    const res = await request(app).post(api('/care-plans')).set('Authorization', await as('admin')).send(body());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ _id: PLAN, status: 'active', patient: { _id: PATIENT, name: 'Lakshmi Devi' }, startDate: '2026-12-24T00:00:00.000Z', endDate: null });

    const data = call<{ data: Record<string, unknown> }>(fakeDb.carePlan.create).data;
    expect(data).toMatchObject({ patientId: PATIENT, status: 'active', createdById: ME, endDate: new Date('2027-03-31T00:00:00Z') });
    expect(data.tasks).toEqual({
      create: [
        { title: 'Check blood pressure', category: 'vitals', frequency: 'every_visit', required: true, instructions: null, sortOrder: 0 },
        { title: 'Assist with a short walk', category: 'mobility', frequency: 'daily', required: false, instructions: 'Only if steady', sortOrder: 1 },
      ],
    });
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'create', resource: 'care_plan', resourceId: PLAN });
  });

  it('a name the patient already uses (any case) → DUPLICATE_NAME; a lost race on the index too', async () => {
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT, name: 'Lakshmi Devi' });
    fakeDb.carePlan.count.mockResolvedValue(1);
    const dup = await request(app).post(api('/care-plans')).set('Authorization', await as('admin')).send(body());
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE_NAME', fieldErrors: { name: 'carePlan.duplicateName' } });
    expect(call<{ where: Record<string, unknown> }>(fakeDb.carePlan.count).where).toMatchObject({ patientId: PATIENT, name: { equals: 'Diabetes care', mode: 'insensitive' } });

    fakeDb.carePlan.count.mockResolvedValue(0);
    fakeDb.carePlan.create.mockRejectedValueOnce(await uniqueViolation());
    const race = await request(app).post(api('/care-plans')).set('Authorization', await as('admin')).send(body());
    expect(race.body.error.code).toBe('DUPLICATE_NAME');
  });

  it('validation: at least one task, start not in the past, end after start, a known patient', async () => {
    const auth = await as('admin');
    const res = await request(app).post(api('/care-plans')).set('Authorization', auth).send(body({ tasks: [], endDate: '2026-12-01' }));
    expect(res.body.error.fieldErrors).toMatchObject({ tasks: 'plan.tasksMin', endDate: 'plan.endBeforeStart' });

    const past = await request(app).post(api('/care-plans')).set('Authorization', auth).send(body({ startDate: '2026-12-23', endDate: null }));
    expect(past.body.error.fieldErrors).toEqual({ startDate: 'plan.startPast' });

    const unknown = await request(app).post(api('/care-plans')).set('Authorization', auth).send(body());
    expect(unknown.body.error.fieldErrors).toEqual({ patientId: 'patient.required' });
  });

  it('admins only', async () => {
    const res = await request(app).post(api('/care-plans')).set('Authorization', await as('caretaker')).send(body());
    expect(res.status).toBe(403);
  });
});

describe('PUT /care-plans/:id', () => {
  it('replaces the task list (care update tasks keep their snapshot: ON DELETE SET NULL) and audits a status change', async () => {
    fakeDb.carePlan.findUnique.mockResolvedValue(planRow());
    const res = await request(app)
      .put(api(`/care-plans/${PLAN}`))
      .set('Authorization', await as('admin'))
      .send({ ...body({ tasks: [{ _id: 't1', ...task({ title: 'Check BP and pulse' }) }] }), status: 'completed' });
    expect(res.status).toBe(200);
    expect(fakeDb.carePlanTask.deleteMany).toHaveBeenCalledWith({ where: { carePlanId: PLAN } });
    const update = call<{ data: Record<string, unknown> }>(fakeDb.carePlan.update).data;
    expect(update).toMatchObject({ status: 'completed', tasks: { create: [expect.objectContaining({ title: 'Check BP and pulse', sortOrder: 0 })] } });
    expect(update).not.toHaveProperty('patientId');
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'status_change', changes: { status: { from: 'active', to: 'completed' } } });
  });

  it('unknown plan → 404; the name check skips the plan itself', async () => {
    const auth = await as('admin');
    expect((await request(app).put(api(`/care-plans/${PLAN}`)).set('Authorization', auth).send(body())).status).toBe(404);
    fakeDb.carePlan.findUnique.mockResolvedValue(planRow());
    await request(app).put(api(`/care-plans/${PLAN}`)).set('Authorization', auth).send(body());
    expect(call<{ where: Record<string, unknown> }>(fakeDb.carePlan.count).where).toMatchObject({ NOT: { id: PLAN } });
  });
});

describe('POST /care-plans/:id/clone', () => {
  it('copies the plan and its tasks to the target patient as a draft', async () => {
    fakeDb.carePlan.findUnique.mockResolvedValue(planRow({ doctorInstructions: 'Sugar before breakfast' }));
    fakeDb.patient.findUnique.mockResolvedValue({ id: TARGET, name: 'Ramesh Gowda' });
    fakeDb.carePlan.create.mockResolvedValue({ id: 'new-plan' });
    const res = await request(app).post(api(`/care-plans/${PLAN}/clone`)).set('Authorization', await as('admin')).send({ targetPatientId: TARGET, name: 'Diabetes care (Ramesh)' });
    expect(res.status).toBe(201);
    const data = call<{ data: Record<string, unknown> }>(fakeDb.carePlan.create).data;
    expect(data).toMatchObject({
      patientId: TARGET,
      name: 'Diabetes care (Ramesh)',
      status: 'draft',
      clonedFromId: PLAN,
      doctorInstructions: 'Sugar before breakfast',
      tasks: { create: [{ title: 'Check blood pressure', category: 'vitals', frequency: 'every_visit', required: true, instructions: null, sortOrder: 0 }] },
    });
  });

  it('unknown target patient → 404; a taken name → DUPLICATE_NAME', async () => {
    const auth = await as('admin');
    fakeDb.carePlan.findUnique.mockResolvedValue(planRow());
    expect((await request(app).post(api(`/care-plans/${PLAN}/clone`)).set('Authorization', auth).send({ targetPatientId: TARGET, name: 'Copy plan' })).status).toBe(404);
    fakeDb.patient.findUnique.mockResolvedValue({ id: TARGET, name: 'Ramesh Gowda' });
    fakeDb.carePlan.count.mockResolvedValue(1);
    expect((await request(app).post(api(`/care-plans/${PLAN}/clone`)).set('Authorization', auth).send({ targetPatientId: TARGET, name: 'Copy plan' })).body.error.code).toBe('DUPLICATE_NAME');
  });
});

describe('GET /care-plans', () => {
  it('filters by patient, status and search (plan or patient name); newest change first', async () => {
    await request(app).get(api('/care-plans')).query({ patientId: PATIENT, status: 'active', search: 'lak' }).set('Authorization', await as('admin'));
    const args = call<{ where: Record<string, unknown>; orderBy: unknown[] }>(fakeDb.carePlan.findMany);
    expect(args.where).toMatchObject({ patientId: PATIENT, status: 'active', OR: [{ name: { contains: 'lak', mode: 'insensitive' } }, { patient: { name: { contains: 'lak', mode: 'insensitive' } } }] });
    expect(args.orderBy[0]).toEqual({ updatedAt: 'desc' });
  });
});

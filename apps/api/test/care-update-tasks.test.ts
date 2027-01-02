import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';
import {
  ADMIN,
  CU,
  OTHER_STAFF,
  PATIENT,
  REJECT_REASON,
  RecordingStorage,
  STAFF,
  TASK_A,
  TASK_B,
  UPLOAD_1,
  UPLOAD_2,
  VISIT,
  api,
  careUpdateRow,
  fileRef,
  lockedRow,
  servePlan,
  submitBody,
  submitVisitRow,
} from './helpers/care-update-fixtures';

/**
 * Per-task submission (ADR 0017): POST /care-updates/task, PUT /care-updates/:id/task, POST /care-updates/:id/withdraw,
 * and what they change for the final visit report, the visit, the staff home and GET /visits/:id.
 */
const writeAudit = vi.hoisted(() => vi.fn());
vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});
vi.mock('../src/common/audit', () => ({ writeAudit }));

const { fakeDb, resetFakeDb, outboxEvents, uniqueViolation } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { setStorage } = await import('../src/infra/storage/storage');

const { app } = createApp();
setStorage(new RecordingStorage());

async function as(role: UserRole, userId: string) {
  return `Bearer ${await signAccessToken({ userId, role, sessionId: '88888888-8888-4888-8888-888888888888' })}`;
}
let keySeq = 0;
const key = () => `task-test-${String(++keySeq).padStart(6, '0')}`;
const audits = () => writeAudit.mock.calls.map((c) => c[1] as { action: string; resource: string; changes?: Record<string, unknown> });
const UPLOAD_3 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
const UPLOAD_4 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4';
const TASK_C = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const TASK_CU_A = 'cccccccc-cccc-4ccc-8ccc-0000000000b1';
const TASK_CU_B = 'cccccccc-cccc-4ccc-8ccc-0000000000b2';

let staff: string;
let otherStaff: string;
let nurse: string;
let admin: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T04:30:00Z') });
  staff = await as('caretaker', STAFF);
  otherStaff = await as('caretaker', OTHER_STAFF);
  nurse = await as('nurse', STAFF);
  admin = await as('admin', ADMIN);
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  resetFakeDb();
  writeAudit.mockReset();
  fakeDb.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => (strings.join('?').includes('nextval') ? [{ n: 7n }] : []));
});

const taskRow = (over: Record<string, unknown> = {}) =>
  careUpdateRow({
    kind: 'task',
    planTaskId: TASK_A,
    completedAt: new Date('2026-12-24T03:45:00Z'),
    checkInAt: null,
    checkOutAt: null,
    temperatureF: null,
    bpSystolic: null,
    bpDiastolic: null,
    pulse: null,
    spo2: null,
    bloodSugar: null,
    nutrition: null,
    mobility: null,
    notes: '',
    photos: [],
    tasks: [{ id: 'dddddddd-dddd-4ddd-8ddd-0000000000b1', carePlanTaskId: TASK_A, title: 'Give metformin 500 mg', category: 'medication', done: true, note: null }],
    ...over,
  });

/** The happy task path: own visit, TASK_A in the plan, no task update yet for it. */
function mockTask(opts: { visit?: Record<string, unknown>; existing?: Record<string, unknown> | null } = {}) {
  fakeDb.visit.findFirst.mockImplementation(async (args: { where: { id: string; caretakerId: string } }) => (args.where.caretakerId === STAFF && args.where.id === VISIT ? submitVisitRow(opts.visit) : null));
  fakeDb.careUpdate.findFirst.mockImplementation(async (args: { where: { kind?: string } }) => (args.where.kind === 'task' ? (opts.existing ?? null) : taskRow({ id: CU })));
  fakeDb.carePlanTask.findMany.mockResolvedValue([{ id: TASK_A, title: 'Give metformin 500 mg', category: 'medication' }]);
  fakeDb.careUpdate.create.mockResolvedValue({ id: CU });
  fakeDb.upload.findFirst.mockImplementation(async (args: { where: { id: string; ownerId: string } }) => (args.where.ownerId === STAFF ? { ...fileRef(args.where.id), context: 'care_update_photo' } : null));
  fakeDb.upload.updateMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) => ({ count: args.where.id.in.length }));
  fakeDb.user.findMany.mockResolvedValue([{ id: ADMIN, notificationPreferences: {} }]);
  servePlan(fakeDb);
}
const taskBody = (over: Record<string, unknown> = {}) => ({ visitId: VISIT, taskId: TASK_A, photoIds: [], note: '', completedAt: '2026-12-24T03:45:00.000Z', clientUpdatedAt: '2026-12-24T03:45:00.000Z', ...over });
const sendTask = (over: Record<string, unknown> = {}, token = staff) => request(app).post(api('/care-updates/task')).set('Authorization', token).set('Idempotency-Key', key()).send(taskBody(over));
const createdData = () => (fakeDb.careUpdate.create.mock.calls[0]![0] as unknown as { data: Record<string, unknown> }).data;

describe('POST /care-updates/task', () => {
  it('stores a pending task update (title and category from the plan) and keeps the visit in progress: no check-out', async () => {
    mockTask();
    const res = await sendTask({ note: 'Took the tablet with water' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ _id: CU, kind: 'task', status: 'pending_approval' });

    const data = createdData();
    expect(data).toMatchObject({ kind: 'task', planTaskId: TASK_A, patientId: PATIENT, caretakerId: STAFF, visitId: VISIT, status: 'pending_approval', notes: 'Took the tablet with water' });
    expect(data.completedAt).toEqual(new Date('2026-12-24T03:45:00.000Z'));
    expect((data.tasks as { create: unknown }).create).toEqual({ carePlanTaskId: TASK_A, title: 'Give metformin 500 mg', category: 'medication', done: true, sortOrder: 0 });
    // No vitals, no check-in/out columns, no visit change.
    for (const col of ['temperatureF', 'pulse', 'bpSystolic', 'checkOutAt', 'checkInAt', 'nutrition', 'mobility']) expect(data[col], col).toBeUndefined();
    expect(fakeDb.visit.updateMany).not.toHaveBeenCalled();
    expect(fakeDb.visit.update).not.toHaveBeenCalled();
    expect(outboxEvents().map(([n]) => n)).not.toContain('visit:status-changed');
    expect(audits().map((a) => `${a.resource}:${a.action}`)).toEqual(['care_update:create']);
    expect(audits()[0]!.changes).toMatchObject({ kind: 'task', taskId: TASK_A, photos: 0 });
  });

  it('a nurse can send a task too', async () => {
    mockTask();
    expect((await sendTask({}, nurse)).status).toBe(201);
  });

  it('no photo works (photos are optional); 3 photos work; 4 are refused with update.taskPhotos', async () => {
    mockTask();
    expect((await sendTask()).status).toBe(201);
    expect(createdData().photos).toBeUndefined();

    resetFakeDb();
    mockTask();
    const three = await sendTask({ photoIds: [UPLOAD_1, UPLOAD_2, UPLOAD_3] });
    expect(three.status).toBe(201);
    expect((createdData().photos as { create: unknown[] }).create).toHaveLength(3);

    resetFakeDb();
    mockTask();
    const four = await sendTask({ photoIds: [UPLOAD_1, UPLOAD_2, UPLOAD_3, UPLOAD_4] });
    expect(four.status).toBe(400);
    expect(four.body.error.fieldErrors).toEqual({ photoIds: 'update.taskPhotos' });
    expect(fakeDb.careUpdate.create).not.toHaveBeenCalled();
  });

  it('a note over 500 characters → 400 update.taskNoteLong; a completedAt in the future → 400 update.taskTime', async () => {
    mockTask();
    const long = await sendTask({ note: 'x'.repeat(501) });
    expect(long.status).toBe(400);
    expect(long.body.error.fieldErrors).toEqual({ note: 'update.taskNoteLong' });
    const future = await sendTask({ completedAt: '2026-12-24T05:00:00.000Z' });
    expect(future.status).toBe(400);
    expect(future.body.error.fieldErrors).toEqual({ completedAt: 'update.taskTime' });
  });

  it('the same task twice → 409 CONFLICT with the existing update’s id and status (the phone reloads the visit)', async () => {
    mockTask({ existing: { id: TASK_CU_A, status: 'pending_approval', version: 1 } });
    const res = await sendTask();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', details: { careUpdateId: TASK_CU_A, status: 'pending_approval' } });
    expect(fakeDb.careUpdate.create).not.toHaveBeenCalled();
  });

  it('two requests at once: the visit row is locked, and the unique index loser also gets CONFLICT with the winner’s id — one update', async () => {
    mockTask();
    let calls = 0;
    // The check inside the lock sees nothing (race), the insert hits care_updates_one_per_task, the re-read finds the winner.
    fakeDb.careUpdate.findFirst.mockImplementation(async (args: { where: { kind?: string } }) => (args.where.kind === 'task' ? (calls++ === 0 ? null : { id: TASK_CU_A, status: 'pending_approval', version: 1 }) : null));
    fakeDb.careUpdate.create.mockRejectedValue(await uniqueViolation());
    const res = await sendTask();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', details: { careUpdateId: TASK_CU_A } });
    const sql = fakeDb.$queryRaw.mock.calls.map((c) => (c[0] as unknown as TemplateStringsArray).join('?'));
    expect(sql.some((s) => /FROM visits WHERE id = \?::uuid FOR UPDATE/.test(s))).toBe(true);
  });

  it('a task that is not part of this visit → 400 update.taskNotInVisit', async () => {
    mockTask();
    const res = await sendTask({ taskId: TASK_C });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ tasks: 'update.taskNotInVisit' });
  });

  it('another caretaker’s visit (or an unknown visit) → 404', async () => {
    mockTask();
    expect((await sendTask({}, otherStaff)).status).toBe(404);
    expect((await sendTask({ visitId: '44444444-4444-4444-8444-000000000000' })).status).toBe(404);
    expect((await sendTask({ visitId: 'not-a-uuid' })).status).toBe(404);
  });

  it('a scheduled visit → 409 CONFLICT (check in first); a cancelled or missed visit → 409 VISIT_CLOSED', async () => {
    mockTask({ visit: { status: 'scheduled', checkInAt: null } });
    const scheduled = await sendTask();
    expect(scheduled.status).toBe(409);
    expect(scheduled.body.error.code).toBe('CONFLICT');
    for (const status of ['cancelled', 'missed']) {
      mockTask({ visit: { status } });
      const res = await sendTask();
      expect(res.body.error.code, status).toBe('VISIT_CLOSED');
    }
    expect(fakeDb.careUpdate.create).not.toHaveBeenCalled();
  });

  it('a late offline task after the visit was completed is accepted', async () => {
    mockTask({ visit: { status: 'completed', checkOutAt: new Date('2026-12-24T04:25:00Z') } });
    const res = await sendTask();
    expect(res.status).toBe(201);
    expect(fakeDb.visit.updateMany).not.toHaveBeenCalled();
  });

  it('family and admin cannot send tasks (403)', async () => {
    mockTask();
    expect((await sendTask({}, admin)).status).toBe(403);
    expect((await sendTask({}, await as('family', '33333333-3333-4333-8333-333333333333'))).status).toBe(403);
  });
});

describe('the final visit report with tasks already sent', () => {
  function mockReport(taskUpdates: Array<Record<string, unknown>>) {
    fakeDb.visit.findFirst.mockResolvedValue(submitVisitRow());
    fakeDb.visit.findUnique.mockResolvedValue({ patientId: PATIENT });
    // liveForVisit (kind visit) → none; the new row afterwards.
    fakeDb.careUpdate.findFirst.mockImplementation(async (args: { where: { kind?: string } }) => (args.where.kind === 'visit' ? null : careUpdateRow()));
    fakeDb.careUpdate.findMany.mockImplementation(async (args: { where: { kind?: string } }) => (args.where.kind === 'task' ? taskUpdates : []));
    fakeDb.carePlanTask.findMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) =>
      [
        { id: TASK_A, title: 'Give metformin 500 mg', category: 'medication' },
        { id: TASK_B, title: 'Check blood sugar', category: 'vitals' },
      ].filter((t) => args.where.id.in.includes(t.id)),
    );
    fakeDb.careUpdate.create.mockResolvedValue({ id: CU });
    fakeDb.upload.findFirst.mockImplementation(async (args: { where: { id: string } }) => ({ ...fileRef(args.where.id), context: 'care_update_photo' }));
    fakeDb.upload.updateMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) => ({ count: args.where.id.in.length }));
    fakeDb.user.findMany.mockResolvedValue([{ id: ADMIN, notificationPreferences: {} }]);
    servePlan(fakeDb);
  }
  const reportTasks = () => ((fakeDb.careUpdate.create.mock.calls[0]![0] as unknown as { data: { tasks: { create: Array<{ carePlanTaskId: string; done: boolean }> } } }).data.tasks.create).map((t) => [t.carePlanTaskId, t.done]);

  it('works after several tasks were sent and completes the visit; the one-live-report check looks only at kind visit', async () => {
    mockReport([
      { id: TASK_CU_A, planTaskId: TASK_A, status: 'approved', version: 1, rejectionReason: null, submittedAt: new Date(), withdrawnAt: null, _count: { photos: 1 } },
      { id: TASK_CU_B, planTaskId: TASK_B, status: 'pending_approval', version: 1, rejectionReason: null, submittedAt: new Date(), withdrawnAt: null, _count: { photos: 0 } },
    ]);
    const res = await request(app)
      .post(api('/care-updates'))
      .set('Authorization', staff)
      .set('Idempotency-Key', key())
      .send(submitBody({ tasks: [{ taskId: TASK_A, title: 'x', category: 'medication', done: false }], photoIds: [] }));
    expect(res.status).toBe(201);
    // A sent task (pending or approved) counts as done even though the phone said done=false; one left out is added.
    expect(reportTasks()).toEqual([
      [TASK_A, true],
      [TASK_B, true],
    ]);
    const liveQuery = fakeDb.careUpdate.findFirst.mock.calls.map((c) => (c[0] as unknown as { where: Record<string, unknown> }).where).find((w) => w.status !== undefined);
    expect(liveQuery).toEqual({ visitId: VISIT, kind: 'visit', status: { not: 'rejected' } });
    expect(fakeDb.visit.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: VISIT, status: 'in_progress' }, data: expect.objectContaining({ status: 'completed' }) }));
    expect((fakeDb.careUpdate.create.mock.calls[0]![0] as unknown as { data: { kind?: string } }).data.kind).toBeUndefined(); // default 'visit'
  });

  it('a rejected task update does not force done: the report keeps what the phone says', async () => {
    mockReport([{ id: TASK_CU_B, planTaskId: TASK_B, status: 'rejected', version: 1, rejectionReason: REJECT_REASON, submittedAt: new Date(), withdrawnAt: null, _count: { photos: 0 } }]);
    const res = await request(app).post(api('/care-updates')).set('Authorization', staff).set('Idempotency-Key', key()).send(submitBody({ photoIds: [] }));
    expect(res.status).toBe(201);
    expect(reportTasks()).toEqual([
      [TASK_A, true],
      [TASK_B, false],
    ]);
  });

  it('PUT /care-updates/:id on a task update → 409 CONFLICT (use the task route)', async () => {
    fakeDb.careUpdate.findFirst.mockResolvedValue({ id: CU, kind: 'task', visitId: VISIT });
    const { visitId: _v, ...rest } = submitBody();
    void _v;
    const res = await request(app).put(api(`/care-updates/${CU}`)).set('Authorization', staff).set('Idempotency-Key', key()).send({ ...rest, baseVersion: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });
});

const REJECTED_AT = new Date('2026-12-24T04:10:00Z');
function mockTaskResubmit(locked: Record<string, unknown> = {}) {
  fakeDb.careUpdate.findFirst.mockResolvedValueOnce({ kind: 'task' }).mockResolvedValue(taskRow({ id: CU, version: 2 }));
  fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow({ kind: 'task', planTaskId: TASK_A, status: 'rejected', reviewedAt: REJECTED_AT, tasks: [{ title: 'Give metformin 500 mg' }], ...locked }));
  fakeDb.upload.findFirst.mockImplementation(async (args: { where: { id: string; ownerId: string } }) => (args.where.ownerId === STAFF ? { ...fileRef(args.where.id), context: 'care_update_photo' } : null));
  fakeDb.upload.updateMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) => ({ count: args.where.id.in.length }));
  fakeDb.user.findMany.mockResolvedValue([{ id: ADMIN, notificationPreferences: {} }]);
}
const resendBody = (over: Record<string, unknown> = {}) => ({ photoIds: [], note: 'Gave it after lunch', completedAt: '2026-12-24T04:15:00.000Z', clientUpdatedAt: '2026-12-24T04:20:00.000Z', baseVersion: 1, ...over });
const resend = (over: Record<string, unknown> = {}, token = staff) => request(app).put(api(`/care-updates/${CU}/task`)).set('Authorization', token).set('Idempotency-Key', key()).send(resendBody(over));

describe('PUT /care-updates/:id/task (fix and send again)', () => {
  it('a rejected task: note and time replaced, review cleared, version + 1, back to pending; earlier photos stay', async () => {
    mockTaskResubmit();
    const res = await resend({ photoIds: [UPLOAD_2] });
    expect(res.status).toBe(200);
    expect(fakeDb.careUpdate.updateMany).toHaveBeenCalledWith({
      where: { id: CU, status: 'rejected', version: 1 },
      data: expect.objectContaining({ notes: 'Gave it after lunch', status: 'pending_approval', version: 2, withdrawnAt: null, reviewedAt: null, rejectionReason: null, rejectionCategory: null }),
    });
    expect(fakeDb.careUpdatePhoto.createMany).toHaveBeenCalledWith({ data: [{ careUpdateId: CU, uploadId: UPLOAD_2, sortOrder: 1 }] });
    expect(fakeDb.careUpdatePhoto.deleteMany).not.toHaveBeenCalled();
    const [, payload] = outboxEvents().find(([n]) => n === 'care-update:submitted')!;
    expect(payload.data.kind).toBe('task');
    expect(audits()[0]).toMatchObject({ action: 'update', changes: { resubmitted: true, kind: 'task', version: 2 } });
  });

  it('kept + new photos above 3 → 400 update.taskPhotos', async () => {
    mockTaskResubmit({ photos: [{ uploadId: UPLOAD_1 }, { uploadId: UPLOAD_2 }] });
    const res = await resend({ photoIds: [UPLOAD_3, UPLOAD_4] });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ photoIds: 'update.taskPhotos' });
  });

  it('not rejected → ALREADY_PROCESSED; stale baseVersion or clientUpdatedAt → VERSION_CONFLICT', async () => {
    mockTaskResubmit({ status: 'pending_approval' });
    expect((await resend()).body.error.code).toBe('ALREADY_PROCESSED');
    mockTaskResubmit();
    expect((await resend({ baseVersion: 2 })).body.error.code).toBe('VERSION_CONFLICT');
    mockTaskResubmit();
    expect((await resend({ clientUpdatedAt: '2026-12-24T04:00:00.000Z' })).body.error.code).toBe('VERSION_CONFLICT');
  });

  it('on a visit report → 409 CONFLICT; another caretaker’s → 404', async () => {
    fakeDb.careUpdate.findFirst.mockResolvedValue({ kind: 'visit' });
    expect((await resend()).body.error.code).toBe('CONFLICT');
    fakeDb.careUpdate.findFirst.mockResolvedValue(null);
    expect((await resend({}, otherStaff)).status).toBe(404);
  });

  it('after a withdraw, sending again reuses the row and clears withdrawn_at', async () => {
    mockTaskResubmit({ withdrawnAt: new Date('2026-12-24T04:12:00Z') });
    const res = await resend();
    expect(res.status).toBe(200);
    expect(fakeDb.careUpdate.create).not.toHaveBeenCalled();
    expect(fakeDb.careUpdate.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ withdrawnAt: null, status: 'pending_approval' }) }));
    expect(audits()[0]!.changes).toMatchObject({ withdrawnCleared: true });
  });
});

describe('POST /care-updates/:id/withdraw ("I did not do this task")', () => {
  const withdraw = (token = staff) => request(app).post(api(`/care-updates/${CU}/withdraw`)).set('Authorization', token).send({});
  function mockWithdraw(locked: Record<string, unknown> = {}) {
    fakeDb.careUpdate.findFirst.mockResolvedValueOnce({ id: CU }).mockResolvedValue(taskRow({ id: CU, status: 'rejected', withdrawnAt: new Date() }));
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow({ kind: 'task', planTaskId: TASK_A, status: 'rejected', reviewedAt: REJECTED_AT, ...locked }));
  }

  it('an own rejected task: stays rejected with withdrawn_at set (history and reason kept); no event for anyone', async () => {
    mockWithdraw();
    const res = await withdraw();
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ kind: 'task', status: 'rejected', withdrawnAt: expect.any(String) });
    expect(fakeDb.careUpdate.updateMany).toHaveBeenCalledWith({ where: { id: CU, status: 'rejected', withdrawnAt: null }, data: { withdrawnAt: expect.any(Date) } });
    expect(audits()[0]).toMatchObject({ action: 'update', changes: { withdrawn: true, kind: 'task' } });
    expect(outboxEvents()).toEqual([]);
  });

  it('pending or approved → ALREADY_PROCESSED; a visit report → CONFLICT; another caretaker’s → 404', async () => {
    mockWithdraw({ status: 'pending_approval' });
    expect((await withdraw()).body.error.code).toBe('ALREADY_PROCESSED');
    mockWithdraw({ kind: 'visit', planTaskId: null });
    expect((await withdraw()).body.error.code).toBe('CONFLICT');
    fakeDb.careUpdate.findFirst.mockReset();
    fakeDb.careUpdate.findFirst.mockResolvedValue(null);
    expect((await withdraw(otherStaff)).status).toBe(404);
  });

  it('a withdrawn task leaves "needs changes": staff home, mine?status=rejected and mine/counts skip it', async () => {
    await request(app).get(api('/staff/home')).set('Authorization', staff);
    expect((fakeDb.careUpdate.findMany.mock.calls[0]![0] as unknown as { where: Record<string, unknown> }).where).toEqual({ caretakerId: STAFF, status: 'rejected', withdrawnAt: null });

    fakeDb.careUpdate.findMany.mockClear();
    await request(app).get(api('/care-updates/mine?status=rejected&kind=task')).set('Authorization', staff);
    expect((fakeDb.careUpdate.findMany.mock.calls[0]![0] as unknown as { where: Record<string, unknown> }).where).toEqual({ caretakerId: STAFF, status: 'rejected', withdrawnAt: null, kind: 'task' });

    await request(app).get(api('/care-updates/mine/counts')).set('Authorization', staff);
    expect((fakeDb.careUpdate.groupBy.mock.calls[0]![0] as unknown as { where: Record<string, unknown> }).where).toEqual({ caretakerId: STAFF, withdrawnAt: null });
  });
});

describe('readers: a task update never makes a visit look reported or shows up as an empty vitals reading', () => {
  it('GET /visits/:id returns taskUpdates for the phone to merge', async () => {
    fakeDb.visit.findFirst.mockResolvedValue({
      ...submitVisitRow(),
      careUpdates: [],
      patient: { id: PATIENT, name: 'Lakshmi Devi', addressArea: 'Jayanagar', addressCity: 'Bengaluru', addressStreet: '1 Main', addressPincode: '560041', latitude: null, longitude: null, dateOfBirth: new Date('1950-03-02'), gender: 'female', allergies: null, conditions: null, mobilityNotes: null, medicalSummary: null, photoUpload: null },
    });
    servePlan(fakeDb);
    fakeDb.careUpdate.findMany.mockResolvedValue([
      { id: TASK_CU_A, planTaskId: TASK_A, status: 'rejected', version: 2, rejectionReason: REJECT_REASON, submittedAt: new Date('2026-12-24T04:00:00Z'), withdrawnAt: null, _count: { photos: 2 } },
    ]);
    const res = await request(app).get(api(`/visits/${VISIT}`)).set('Authorization', staff);
    expect(res.status).toBe(200);
    expect(res.body.data.taskUpdates).toEqual([{ taskId: TASK_A, careUpdateId: TASK_CU_A, status: 'rejected', version: 2, reason: REJECT_REASON, submittedAt: '2026-12-24T04:00:00.000Z', photos: 2, withdrawn: false }]);
    expect((fakeDb.careUpdate.findMany.mock.calls[0]![0] as unknown as { where: Record<string, unknown> }).where).toEqual({ visitId: VISIT, kind: 'task' });
  });

  it('staff visits and family visits link the visit report only', async () => {
    const { staffVisitSelect } = await import('../src/modules/visits/visit.serializer');
    expect(staffVisitSelect.careUpdates.where).toEqual({ kind: 'visit' });
  });

  it('patient vitals and the patient/care-team reports read visit reports only (no double count, no empty readings)', async () => {
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT });
    await request(app).get(api(`/patients/${PATIENT}/vitals`)).set('Authorization', admin);
    const vitals = fakeDb.careUpdate.findMany.mock.calls.map((c) => (c[0] as unknown as { where: Record<string, unknown> }).where);
    expect(vitals.length).toBeGreaterThan(0);
    for (const w of vitals) expect(w).toMatchObject({ status: 'approved', kind: 'visit' });

    fakeDb.careUpdate.findMany.mockClear();
    fakeDb.patient.findMany.mockResolvedValue([{ id: PATIENT, name: 'Lakshmi Devi', carePlans: [] }]);
    await request(app).get(api('/reports/patient_summary?startDate=2026-12-01&endDate=2026-12-24')).set('Authorization', admin);
    fakeDb.visit.findMany.mockResolvedValue([]);
    await request(app).get(api('/reports/caretaker_activity?startDate=2026-12-01&endDate=2026-12-24')).set('Authorization', admin);
    const reads = fakeDb.careUpdate.findMany.mock.calls.map((c) => (c[0] as unknown as { where: Record<string, unknown> }).where);
    expect(reads.length).toBe(2);
    for (const w of reads) expect(w).toMatchObject({ kind: 'visit' });
  });

  it('admin detail of a visit report lists the tasks already sent, with their status', async () => {
    fakeDb.careUpdate.findFirst.mockResolvedValue(careUpdateRow());
    fakeDb.careUpdate.findMany.mockImplementation(async (args: { where: { kind?: string } }) =>
      args.where.kind === 'task' ? [{ id: TASK_CU_A, status: 'approved', submittedAt: new Date('2026-12-24T04:00:00Z'), withdrawnAt: null, tasks: [{ title: 'Give metformin 500 mg' }] }] : [],
    );
    const res = await request(app).get(api(`/care-updates/${CU}`)).set('Authorization', admin);
    expect(res.status).toBe(200);
    expect(res.body.data.kind).toBe('visit');
    expect(res.body.data.sentTasks).toEqual([{ _id: TASK_CU_A, title: 'Give metformin 500 mg', status: 'approved', submittedAt: '2026-12-24T04:00:00.000Z', withdrawn: false }]);
  });

  it('admin list filters by kind', async () => {
    await request(app).get(api('/care-updates?kind=task&status=pending_approval')).set('Authorization', admin);
    expect((fakeDb.careUpdate.findMany.mock.calls[0]![0] as unknown as { where: unknown }).where).toEqual({ AND: [{ status: 'pending_approval' }, { kind: 'task' }] });
  });
});

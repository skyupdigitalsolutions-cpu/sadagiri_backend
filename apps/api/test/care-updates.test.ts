import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';
import {
  ADMIN,
  ADMIN_QUIET,
  CU,
  DOCTOR,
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
  approved,
  careUpdateRow,
  fileRef,
  lockedRow,
  rejected,
  servePlan,
  submitBody,
  submitVisitRow,
} from './helpers/care-update-fixtures';

const writeAudit = vi.hoisted(() => vi.fn());
vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});
vi.mock('../src/common/audit', () => ({ writeAudit }));

const { fakeDb, resetFakeDb, outboxEvents, notifications, uniqueViolation } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { setStorage } = await import('../src/infra/storage/storage');
const { concernTitle, nextAlertReference } = await import('../src/modules/alerts/concern-alerts');

const { app } = createApp();
setStorage(new RecordingStorage());

async function as(role: UserRole, userId: string) {
  return `Bearer ${await signAccessToken({ userId, role, sessionId: '88888888-8888-4888-8888-888888888888' })}`;
}
let keySeq = 0;
const key = () => `cu-test-${String(++keySeq).padStart(6, '0')}`;
const sqlOf = (i: number) => (fakeDb.$queryRaw.mock.calls[i]![0] as unknown as TemplateStringsArray).join('?');
const allSql = () => fakeDb.$queryRaw.mock.calls.map((_, i) => sqlOf(i));
const audits = () => writeAudit.mock.calls.map((c) => c[1] as { action: string; resource: string; changes?: Record<string, unknown> });

let staff: string;
let nurse: string;
let admin: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T04:30:00Z') });
  staff = await as('caretaker', STAFF);
  nurse = await as('nurse', STAFF);
  admin = await as('admin', ADMIN);
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  resetFakeDb();
  writeAudit.mockReset();
  fakeDb.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => (strings.join('?').includes('nextval') ? [{ n: 7n }] : []));
});

/** The happy submit path; `uploadsBy` decides whose uploads exist. */
function mockSubmit(opts: { visit?: Record<string, unknown>; live?: unknown; uploadsBy?: string; created?: Record<string, unknown> } = {}) {
  fakeDb.visit.findFirst.mockImplementation(async (args: { where: { id: string; caretakerId: string } }) => (args.where.caretakerId === STAFF ? submitVisitRow(opts.visit) : null));
  fakeDb.careUpdate.findFirst.mockResolvedValueOnce(opts.live ?? null).mockResolvedValue(careUpdateRow(opts.created));
  fakeDb.upload.findFirst.mockImplementation(async (args: { where: { id: string; ownerId: string; context: { in: string[] } } }) =>
    args.where.ownerId === (opts.uploadsBy ?? STAFF) && args.where.context.in.includes('care_update_photo') ? { ...fileRef(args.where.id), context: 'care_update_photo' } : null,
  );
  fakeDb.upload.updateMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) => ({ count: args.where.id.in.length }));
  fakeDb.carePlanTask.findMany.mockResolvedValue([{ id: TASK_A, title: 'Give metformin 500 mg', category: 'medication' }]);
  fakeDb.careUpdate.create.mockResolvedValue({ id: CU });
  servePlan(fakeDb);
  fakeDb.alert.create.mockResolvedValue({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1' });
  fakeDb.user.findMany.mockResolvedValue([
    { id: ADMIN, notificationPreferences: {} },
    { id: ADMIN_QUIET, notificationPreferences: { newSubmissions: false } },
  ]);
}
const submit = (body: Record<string, unknown> = {}, token = staff) => request(app).post(api('/care-updates')).set('Authorization', token).set('Idempotency-Key', key()).send(submitBody(body));

describe('POST /care-updates', () => {
  it('stores a pending update: task snapshot from the plan, photos claimed and attached, visit checked out', async () => {
    mockSubmit();
    const res = await submit({ photoIds: [UPLOAD_1, UPLOAD_2] });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ _id: CU, status: 'pending_approval', version: 1, taskIds: [TASK_A, TASK_B] });

    // Visit lookup is scoped to the caller; submissions for one visit are serialised with a row lock.
    expect(fakeDb.visit.findFirst.mock.calls[0]![0]).toMatchObject({ where: { id: VISIT, caretakerId: STAFF } });
    expect(allSql().some((s) => /FROM visits WHERE id = \?::uuid FOR UPDATE/.test(s))).toBe(true);

    const data = (fakeDb.careUpdate.create.mock.calls[0]![0] as unknown as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ patientId: PATIENT, caretakerId: STAFF, visitId: VISIT, status: 'pending_approval', pulse: 72, bpSystolic: 130, bpDiastolic: 85, temperatureF: 98.6, withinRadius: true });
    expect(data.clientUpdatedAt).toEqual(new Date('2026-12-24T04:24:00.000Z'));
    // Title and category come from the plan task, not the phone; an unknown task keeps what was sent.
    expect((data.tasks as { create: unknown[] }).create).toEqual([
      { carePlanTaskId: TASK_A, title: 'Give metformin 500 mg', category: 'medication', done: true, sortOrder: 0 },
      { carePlanTaskId: null, title: 'Check blood sugar', category: 'vitals', done: false, sortOrder: 1 },
    ]);
    expect((data.photos as { create: unknown[] }).create).toEqual([
      { uploadId: UPLOAD_1, sortOrder: 0 },
      { uploadId: UPLOAD_2, sortOrder: 1 },
    ]);
    expect(fakeDb.upload.findFirst.mock.calls[0]![0]).toMatchObject({ where: { id: UPLOAD_1, ownerId: STAFF, context: { in: ['care_update_photo'] }, attachedAt: null } });
    expect(fakeDb.upload.updateMany).toHaveBeenCalledWith({ where: { id: { in: [UPLOAD_1, UPLOAD_2] }, attachedAt: null }, data: { attachedAt: expect.any(Date), ownerId: STAFF } });

    // The in-progress visit is completed at checkOutAt (care-mobile never calls check-out itself).
    expect(fakeDb.visit.updateMany).toHaveBeenCalledWith({ where: { id: VISIT, status: 'in_progress' }, data: { status: 'completed', checkOutAt: new Date('2026-12-24T04:25:00.000Z'), version: { increment: 1 } } });
    expect(audits().map((a) => `${a.resource}:${a.action}`)).toEqual(['visit:status_change', 'care_update:create']);
  });

  it('care-update:submitted goes to admins; only admins with newSubmissions on are notified', async () => {
    mockSubmit();
    await submit();
    expect(outboxEvents().find(([n]) => n === 'care-update:submitted')).toEqual([
      'care-update:submitted',
      { to: ['role:admin'], data: { careUpdateId: CU, kind: 'visit', patientId: PATIENT, patientName: 'Lakshmi Devi', caretakerName: 'Asha Nair' } },
    ]);
    const forAdmins = notifications().filter((n) => n.type === 'care_update_submitted');
    expect(forAdmins.map((n) => n.recipientId)).toEqual([ADMIN]);
    expect(forAdmins[0]).toMatchObject({ title: 'New care update from Asha Nair for Lakshmi Devi', body: 'Pending your review', link: `/approvals?id=${CU}` });
  });

  it('a completed visit (checked out already) keeps its check-out and is not touched', async () => {
    mockSubmit({ visit: { status: 'completed', checkOutAt: new Date('2026-12-24T04:00:00Z') } });
    const res = await submit();
    expect(res.status).toBe(201);
    expect((fakeDb.careUpdate.create.mock.calls[0]![0] as unknown as { data: { checkOutAt: Date } }).data.checkOutAt).toEqual(new Date('2026-12-24T04:00:00Z'));
    expect(fakeDb.visit.updateMany).not.toHaveBeenCalled();
  });

  it('a medium concern raises an open alert CN-YYMM-#### for admins and the patient’s staff room, without paging the doctor', async () => {
    mockSubmit();
    const res = await submit({ concern: { severity: 'medium', description: 'Swollen left ankle since morning' } });
    expect(res.status).toBe(201);
    expect(fakeDb.alert.create).toHaveBeenCalledWith({
      data: {
        reference: 'CN-2612-0007',
        source: 'concern',
        patientId: PATIENT,
        careUpdateId: CU,
        visitId: VISIT,
        severity: 'medium',
        title: 'Concern: Swollen left ankle since morning',
        description: 'Swollen left ankle since morning',
        reportedById: STAFF,
      },
      select: { id: true },
    });
    expect(fakeDb.alertEvent.create).toHaveBeenCalledWith({ data: { alertId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', action: 'reported', actorId: STAFF, status: 'open' } });
    expect(outboxEvents().find(([n]) => n === 'alert:new')?.[1]).toEqual({
      to: ['role:admin', `patient:${PATIENT}:staff`],
      data: { alertId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', patientId: PATIENT, patientName: 'Lakshmi Devi', source: 'concern', severity: 'medium', title: 'Concern: Swollen left ankle since morning' },
    });
    expect(notifications().filter((n) => n.type === 'concern_raised')).toEqual([]);
    expect(notifications().find((n) => n.recipientId === ADMIN)?.body).toBe('Pending your review · includes a medium concern');
  });

  it('a critical concern also notifies the patient’s doctor', async () => {
    mockSubmit();
    fakeDb.patientAssignment.findFirst.mockResolvedValue({ staff: { id: DOCTOR, name: 'Dr Kavya Rao', mobile: '+919876500021', specialisation: null } });
    await submit({ concern: { severity: 'critical', description: 'Fell in the bathroom, head injury' } });
    expect(notifications().find((n) => n.type === 'concern_raised')).toMatchObject({ recipientId: DOCTOR, title: 'Critical concern for Lakshmi Devi', link: 'alerts' });
  });

  it('someone else’s visit → 404, nothing written', async () => {
    mockSubmit();
    const res = await submit({}, await as('caretaker', OTHER_STAFF));
    expect(res.status).toBe(404);
    expect(fakeDb.careUpdate.create).not.toHaveBeenCalled();
    expect(outboxEvents()).toEqual([]);
  });

  it('a photo uploaded by a different user → 400 photoIds, nothing written', async () => {
    mockSubmit({ uploadsBy: OTHER_STAFF });
    const res = await submit();
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ photoIds: 'update.photoMissing' });
    expect(fakeDb.careUpdate.create).not.toHaveBeenCalled();
    expect(fakeDb.upload.updateMany).not.toHaveBeenCalled();
  });

  it('a photo already attached elsewhere, or reused twice in one update → 400 photoIds', async () => {
    mockSubmit();
    fakeDb.upload.findFirst.mockResolvedValue(null);
    expect((await submit()).body.error.fieldErrors).toEqual({ photoIds: 'update.photoMissing' });
    mockSubmit();
    expect((await submit({ photoIds: [UPLOAD_1, UPLOAD_1] })).body.error.fieldErrors).toEqual({ photoIds: 'update.photoMissing' });
  });

  it('one live update per visit: pending/approved exists → 409 VISIT_CLOSED; a race on the unique index → VISIT_CLOSED', async () => {
    mockSubmit({ live: { id: 'x', status: 'pending_approval' } });
    let res = await submit();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VISIT_CLOSED');

    mockSubmit();
    fakeDb.careUpdate.create.mockRejectedValue(await uniqueViolation());
    res = await submit();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VISIT_CLOSED');
  });

  it('a visit not yet checked in → 409 CONFLICT; cancelled or missed → VISIT_CLOSED', async () => {
    mockSubmit({ visit: { status: 'scheduled', checkInAt: null } });
    expect((await submit()).body.error.code).toBe('CONFLICT');
    mockSubmit({ visit: { status: 'cancelled' } });
    expect((await submit()).body.error.code).toBe('VISIT_CLOSED');
  });

  it('checks the form rules: a done task, vitals ranges, whole numbers, weight ≥ 1 kg, concern text', async () => {
    mockSubmit();
    const res = await submit({
      tasks: [{ taskId: TASK_A, title: 'x', category: 'medication', done: false }],
      vitals: { pulse: 300, systolic: 120, diastolic: 130, spo2: 97.5, weightKg: 0.7 },
      concern: { severity: 'low', description: 'bad' },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({
      tasks: 'update.tasks',
      concern: 'update.concern',
      'vitals.pulse': 'vitals.pulse',
      'vitals.diastolic': 'vitals.bpOrder',
      'vitals.spo2': 'vitals.spo2',
      'vitals.weightKg': 'vitals.weight',
    });
  });

  it('nurses must record the core vitals', async () => {
    mockSubmit();
    const res = await submit({ vitals: { bloodSugar: 120 } }, nurse);
    expect(res.body.error.fieldErrors).toMatchObject({ 'vitals.temperatureF': 'vitals.required', 'vitals.pulse': 'vitals.required', 'vitals.spo2': 'vitals.required' });
  });

  it('tasks must be the visit’s applicable plan tasks, each once → else 400 tasks: update.taskNotInVisit, nothing written', async () => {
    const bad = async (body: Record<string, unknown>, setup?: () => void) => {
      mockSubmit();
      setup?.();
      const res = await submit(body);
      expect(res.status).toBe(400);
      expect(res.body.error.fieldErrors).toEqual({ tasks: 'update.taskNotInVisit' });
      expect(fakeDb.careUpdate.create).not.toHaveBeenCalled();
      expect(fakeDb.upload.updateMany).not.toHaveBeenCalled();
    };
    // Not in the plan at all.
    await bad({ tasks: [{ taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9', title: 'Made up', category: 'medication', done: true }] });
    // TASK_B is daily: on a later visit the same day it is not offered.
    await bad({}, () => fakeDb.visit.findMany.mockResolvedValue([{ id: '44444444-4444-4444-8444-000000000001', date: new Date('2026-12-24T00:00:00Z'), startTime: new Date('1970-01-01T07:00:00Z') }]));
    // The same task twice.
    await bad({ tasks: [{ taskId: TASK_A, title: 'x', category: 'medication', done: true }, { taskId: TASK_A, title: 'x', category: 'medication', done: true }] });
    // No active plan: no task can be submitted.
    await bad({}, () => fakeDb.carePlan.findMany.mockResolvedValue([]));
  });

  it('a later visit the same day may still submit its every-visit tasks', async () => {
    mockSubmit();
    fakeDb.visit.findMany.mockResolvedValue([{ id: '44444444-4444-4444-8444-000000000001', date: new Date('2026-12-24T00:00:00Z'), startTime: new Date('1970-01-01T07:00:00Z') }]);
    const res = await submit({ tasks: [{ taskId: TASK_A, title: 'x', category: 'medication', done: true }] });
    expect(res.status).toBe(201);
  });

  it('a check-out in the future is refused', async () => {
    mockSubmit();
    const res = await submit({ checkOutAt: '2026-12-24T06:00:00.000Z' });
    expect(res.body.error.fieldErrors).toEqual({ checkOutAt: 'visit.checkInTime' });
  });
});

/* ───────────── Resubmit ───────────── */
function mockResubmit(locked: Record<string, unknown>) {
  fakeDb.careUpdate.findFirst.mockResolvedValueOnce({ id: CU, kind: 'visit', visitId: VISIT }).mockResolvedValue(careUpdateRow({ version: 2 }));
  fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow(locked));
  fakeDb.visit.findUnique.mockResolvedValue({ id: VISIT, patientId: PATIENT, date: new Date('2026-12-24T00:00:00Z'), startTime: new Date('1970-01-01T09:00:00Z') });
  fakeDb.careUpdateTask.findMany.mockResolvedValue([]);
  servePlan(fakeDb);
  fakeDb.upload.findFirst.mockImplementation(async (args: { where: { id: string; ownerId: string } }) => (args.where.ownerId === STAFF ? { ...fileRef(args.where.id), context: 'care_update_photo' } : null));
  fakeDb.upload.updateMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) => ({ count: args.where.id.in.length }));
  fakeDb.alert.create.mockResolvedValue({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2' });
  fakeDb.user.findMany.mockResolvedValue([{ id: ADMIN, notificationPreferences: {} }]);
}
const REJECTED_AT = new Date('2026-12-24T04:26:00Z');
const resubmitBody = (over: Record<string, unknown> = {}) => {
  const { visitId: _drop, ...rest } = submitBody();
  void _drop;
  return { ...rest, baseVersion: 1, clientUpdatedAt: '2026-12-24T04:28:00.000Z', ...over };
};
const resubmit = (body: Record<string, unknown> = {}, token = staff) => request(app).put(api(`/care-updates/${CU}`)).set('Authorization', token).set('Idempotency-Key', key()).send(resubmitBody(body));

describe('PUT /care-updates/:id (resubmit)', () => {
  it('replaces the content, clears the review, version + 1, back to pending; earlier photos stay, new ones are added', async () => {
    mockResubmit({ status: 'rejected', reviewedAt: REJECTED_AT, photos: [{ uploadId: UPLOAD_1 }, { uploadId: 'bbbbbbbb-bbbb-4bbb-8bbb-0000000000ff' }] });
    const res = await resubmit({ photoIds: [UPLOAD_1, UPLOAD_2] });
    expect(res.status).toBe(200);
    expect(allSql()[0]).toMatch(/FROM care_updates WHERE id = \?::uuid FOR UPDATE/);

    const update = fakeDb.careUpdate.updateMany.mock.calls[0]![0] as unknown as { where: unknown; data: Record<string, unknown> };
    expect(update.where).toEqual({ id: CU, status: 'rejected', version: 1 });
    expect(update.data).toMatchObject({ status: 'pending_approval', version: 2, reviewedById: null, reviewedAt: null, rejectionReason: null, rejectionCategory: null });
    // care-mobile never resends earlier photos: they stay; only the new one is claimed and appended.
    expect(fakeDb.upload.findFirst).toHaveBeenCalledTimes(1);
    expect(fakeDb.upload.findFirst.mock.calls[0]![0]).toMatchObject({ where: { id: UPLOAD_2 } });
    expect(fakeDb.careUpdatePhoto.deleteMany).not.toHaveBeenCalled();
    expect(fakeDb.careUpdatePhoto.createMany).toHaveBeenCalledWith({ data: [{ careUpdateId: CU, uploadId: UPLOAD_2, sortOrder: 2 }] });
    expect(fakeDb.careUpdateTask.deleteMany).toHaveBeenCalledWith({ where: { careUpdateId: CU } });

    expect(outboxEvents().find(([n]) => n === 'care-update:submitted')?.[1].to).toEqual(['role:admin']);
    expect(notifications()[0]).toMatchObject({ recipientId: ADMIN, body: 'Corrected and resubmitted' });
    expect(audits()[0]).toMatchObject({ action: 'update', resource: 'care_update', changes: { resubmitted: true, version: 2 } });
  });

  it('tasks: the visit’s applicable set, plus plan tasks already in the snapshot; anything else → 400 update.taskNotInVisit', async () => {
    // The plan changed after the rejection: TASK_B is gone, but it is in the update's snapshot, so it stays valid.
    mockResubmit({ status: 'rejected', reviewedAt: REJECTED_AT });
    servePlan(fakeDb, [{ id: TASK_A, frequency: 'every_visit' }]);
    fakeDb.careUpdateTask.findMany.mockResolvedValue([{ carePlanTaskId: TASK_B }]);
    expect((await resubmit()).status).toBe(200);

    fakeDb.careUpdate.updateMany.mockClear();
    mockResubmit({ status: 'rejected', reviewedAt: REJECTED_AT });
    const res = await resubmit({ tasks: [{ taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9', title: 'Made up', category: 'medication', done: true }] });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ tasks: 'update.taskNotInVisit' });
    expect(fakeDb.careUpdate.updateMany).not.toHaveBeenCalled();
  });

  it('kept + new photos above 5 → 400 photoIds', async () => {
    const five = Array.from({ length: 5 }, (_, i) => ({ uploadId: `bbbbbbbb-bbbb-4bbb-8bbb-00000000010${i}` }));
    mockResubmit({ status: 'rejected', reviewedAt: REJECTED_AT, photos: five });
    const res = await resubmit({ photoIds: [UPLOAD_2] });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ photoIds: 'update.photos' });
  });

  it('resubmitting a pending update → 409 ALREADY_PROCESSED', async () => {
    mockResubmit({ status: 'pending_approval' });
    const res = await resubmit();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALREADY_PROCESSED');
    expect(fakeDb.careUpdate.updateMany).not.toHaveBeenCalled();
  });

  it('a stale baseVersion → VERSION_CONFLICT', async () => {
    mockResubmit({ status: 'rejected', version: 3, reviewedAt: REJECTED_AT });
    const res = await resubmit({ baseVersion: 2 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('a draft last changed before the rejection (stale clientUpdatedAt) → VERSION_CONFLICT', async () => {
    mockResubmit({ status: 'rejected', reviewedAt: REJECTED_AT });
    const res = await resubmit({ clientUpdatedAt: '2026-12-24T04:20:00.000Z' });
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('someone else’s update → 404', async () => {
    fakeDb.careUpdate.findFirst.mockResolvedValue(null);
    const res = await resubmit({}, await as('caretaker', OTHER_STAFF));
    expect(res.status).toBe(404);
    expect(fakeDb.careUpdate.findFirst.mock.calls[0]![0]).toMatchObject({ where: { id: CU, caretakerId: OTHER_STAFF } });
  });

  it('the same concern again raises no second alert; a changed one does', async () => {
    const concern = { severity: 'medium', description: 'Swollen left ankle since morning' };
    mockResubmit({ status: 'rejected', reviewedAt: REJECTED_AT, concerns: [concern] });
    await resubmit({ concern });
    expect(fakeDb.alert.create).not.toHaveBeenCalled();

    resetFakeDb();
    mockResubmit({ status: 'rejected', reviewedAt: REJECTED_AT, concerns: [concern] });
    fakeDb.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => (strings.join('?').includes('nextval') ? [{ n: 8n }] : []));
    await resubmit({ concern: { severity: 'high', description: 'Ankle now red and hot' } });
    expect(fakeDb.alert.create.mock.calls[0]![0]).toMatchObject({ data: { reference: 'CN-2612-0008', severity: 'high' } });
  });
});

/* ───────────── Approve / reject ───────────── */
describe('approve and reject', () => {
  it('approve: locks the row, guards by version, writes approval_records + audit, notifies the caretaker', async () => {
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow());
    fakeDb.careUpdate.findFirst.mockResolvedValue(approved());
    fakeDb.user.findMany.mockResolvedValue([]);
    const res = await request(app).post(api(`/care-updates/${CU}/approve`)).set('Authorization', admin).set('Idempotency-Key', key());
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'approved', review: { reviewer: { _id: ADMIN, name: 'Kavya Admin' } }, unreviewed: false });
    expect(allSql()[0]).toMatch(/FOR UPDATE/);
    expect(fakeDb.careUpdate.updateMany).toHaveBeenCalledWith({ where: { id: CU, status: 'pending_approval', version: 1 }, data: { status: 'approved', reviewedById: ADMIN, reviewedAt: expect.any(Date) } });
    expect(fakeDb.approvalRecord.create).toHaveBeenCalledWith({ data: { subjectType: 'care_update', subjectId: CU, decision: 'approved', version: 1, decidedById: ADMIN, decidedAt: expect.any(Date) } });
    expect(audits()[0]).toMatchObject({ action: 'approve', resource: 'care_update' });
    expect(notifications()).toEqual([expect.objectContaining({ recipientId: STAFF, type: 'care_update_approved', title: 'Your care update for Lakshmi Devi has been approved', link: `submission/${CU}` })]);
  });

  it('approving twice → ALREADY_PROCESSED, nothing written the second time', async () => {
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow({ status: 'approved' }));
    const res = await request(app).post(api(`/care-updates/${CU}/approve`)).set('Authorization', admin).set('Idempotency-Key', key());
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALREADY_PROCESSED');
    expect(fakeDb.careUpdate.updateMany).not.toHaveBeenCalled();
    expect(fakeDb.approvalRecord.create).not.toHaveBeenCalled();
    expect(outboxEvents()).toEqual([]);
  });

  it('approve loses a race (the guarded update changes nothing) → ALREADY_PROCESSED, rolled back', async () => {
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow());
    fakeDb.careUpdate.updateMany.mockResolvedValue({ count: 0 });
    const res = await request(app).post(api(`/care-updates/${CU}/approve`)).set('Authorization', admin).set('Idempotency-Key', key());
    expect(res.body.error.code).toBe('ALREADY_PROCESSED');
    expect(fakeDb.approvalRecord.create).not.toHaveBeenCalled();
  });

  it('reject: reason and category required', async () => {
    const res = await request(app).post(api(`/care-updates/${CU}/reject`)).set('Authorization', admin).set('Idempotency-Key', key()).send({ reason: 'too short' });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ category: 'reject.category', reason: 'reject.reasonShort' });
  });

  it('reject: stores reason and category on the update and in approval_records; the caretaker is told why', async () => {
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow());
    fakeDb.careUpdate.findFirst.mockResolvedValue(rejected());
    const res = await request(app).post(api(`/care-updates/${CU}/reject`)).set('Authorization', admin).set('Idempotency-Key', key()).send({ reason: REJECT_REASON, category: 'incorrect_information' });
    expect(res.status).toBe(200);
    expect(res.body.data.review).toMatchObject({ reason: REJECT_REASON, category: 'incorrect_information' });
    expect(fakeDb.careUpdate.updateMany.mock.calls[0]![0]).toMatchObject({ data: { status: 'rejected', rejectionReason: REJECT_REASON, rejectionCategory: 'incorrect_information' } });
    expect(fakeDb.approvalRecord.create.mock.calls[0]![0]).toMatchObject({ data: { decision: 'rejected', reason: REJECT_REASON, category: 'incorrect_information', version: 1 } });
    expect(notifications()).toEqual([expect.objectContaining({ recipientId: STAFF, type: 'care_update_rejected', body: REJECT_REASON, title: 'Your care update for Lakshmi Devi needs changes — tap to view feedback' })]);
    expect(outboxEvents().find(([n]) => n === 'care-update:rejected')?.[1].data).toEqual({ careUpdateId: CU, kind: 'visit', patientId: PATIENT, patientName: 'Lakshmi Devi', reason: REJECT_REASON });
  });

  it('reject after approve → ALREADY_PROCESSED', async () => {
    fakeDb.careUpdate.findUnique.mockResolvedValue(lockedRow({ status: 'approved' }));
    const res = await request(app).post(api(`/care-updates/${CU}/reject`)).set('Authorization', admin).set('Idempotency-Key', key()).send({ reason: REJECT_REASON, category: 'other' });
    expect(res.body.error.code).toBe('ALREADY_PROCESSED');
  });

  it('staff cannot approve', async () => {
    const res = await request(app).post(api(`/care-updates/${CU}/approve`)).set('Authorization', staff).set('Idempotency-Key', key());
    expect(res.status).toBe(403);
  });
});

/* ───────────── Reads ───────────── */
describe('reads', () => {
  it('history: submissions and decisions in order', async () => {
    fakeDb.careUpdate.count.mockResolvedValue(1);
    const asha = { name: 'Asha Nair', role: 'caretaker' };
    const kavya = { name: 'Kavya Admin', role: 'admin' };
    fakeDb.auditLog.findMany.mockResolvedValue([
      { action: 'create', changes: { version: 1 }, createdAt: new Date('2026-12-24T04:25:00Z'), performedBy: asha },
      { action: 'update', changes: { resubmitted: true, version: 2 }, createdAt: new Date('2026-12-24T04:40:00Z'), performedBy: asha },
    ]);
    fakeDb.approvalRecord.findMany.mockResolvedValue([
      { decision: 'rejected', reason: REJECT_REASON, version: 1, decidedAt: new Date('2026-12-24T04:30:00Z'), decidedBy: kavya },
      { decision: 'approved', reason: null, version: 2, decidedAt: new Date('2026-12-24T04:50:00Z'), decidedBy: kavya },
    ]);
    const res = await request(app).get(api(`/care-updates/${CU}/history`)).set('Authorization', admin);
    expect(res.body.data).toEqual([
      { action: 'submitted', actor: 'Asha Nair', role: 'caretaker', timestamp: '2026-12-24T04:25:00.000Z', version: 1 },
      { action: 'rejected', actor: 'Kavya Admin', role: 'admin', timestamp: '2026-12-24T04:30:00.000Z', version: 1, reason: REJECT_REASON },
      { action: 'resubmitted', actor: 'Asha Nair', role: 'caretaker', timestamp: '2026-12-24T04:40:00.000Z', version: 2 },
      { action: 'approved', actor: 'Kavya Admin', role: 'admin', timestamp: '2026-12-24T04:50:00.000Z', version: 2 },
    ]);
  });

  it('counts (admin) and mine/counts (staff, own only)', async () => {
    fakeDb.careUpdate.groupBy.mockResolvedValue([
      { status: 'pending_approval', _count: { _all: 2 } },
      { status: 'approved', _count: { _all: 5 } },
    ]);
    const all = await request(app).get(api('/care-updates/counts')).set('Authorization', admin);
    expect(all.body.data).toEqual({ all: 7, pending_approval: 2, approved: 5, rejected: 0 });
    await request(app).get(api('/care-updates/mine/counts')).set('Authorization', staff);
    expect(fakeDb.careUpdate.groupBy.mock.calls[1]![0]).toMatchObject({ where: { caretakerId: STAFF } });
  });

  it('mine: own submissions, newest first, status filter; includes the draft fields', async () => {
    fakeDb.careUpdate.findMany.mockResolvedValue([rejected()]);
    fakeDb.careUpdate.count.mockResolvedValue(1);
    const res = await request(app).get(api('/care-updates/mine?status=rejected')).set('Authorization', staff);
    expect(fakeDb.careUpdate.findMany.mock.calls[0]![0]).toMatchObject({ where: { caretakerId: STAFF, status: 'rejected' }, orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }] });
    expect(res.body.data[0]).toMatchObject({ review: { reason: REJECT_REASON, category: 'incorrect_information' }, nutrition: { waterGlasses: 4 }, mobility: { activities: ['walk_indoor'] }, taskIds: [TASK_A, TASK_B] });
  });

  it('GET /:id as staff: own only (else 404)', async () => {
    await request(app).get(api(`/care-updates/${CU}`)).set('Authorization', await as('caretaker', OTHER_STAFF));
    expect(fakeDb.careUpdate.findFirst.mock.calls[0]![0]).toMatchObject({ where: { id: CU, caretakerId: OTHER_STAFF } });
  });

  it('GET /:id as admin: the update plus up to 3 previous approved updates of the patient', async () => {
    fakeDb.careUpdate.findFirst.mockResolvedValue(careUpdateRow());
    fakeDb.careUpdate.findMany.mockResolvedValue([approved({ id: 'cccccccc-cccc-4ccc-8ccc-000000000099' })]);
    const res = await request(app).get(api(`/care-updates/${CU}`)).set('Authorization', admin);
    expect(res.body.data).toMatchObject({ _id: CU, unreviewed: true, withinRadius: true, previous: [{ _id: 'cccccccc-cccc-4ccc-8ccc-000000000099', status: 'approved' }] });
    expect(fakeDb.careUpdate.findMany.mock.calls[0]![0]).toMatchObject({ where: { patientId: PATIENT, status: 'approved', id: { not: CU } }, take: 3 });
    expect(res.body.data.vitals).toEqual({ temperatureF: 98.6, pulse: 72, systolic: 130, diastolic: 85, spo2: 97, bloodSugar: 140 });
  });

  it('admin list: status filter, oldest first for the queue, done-task categories, visit date range', async () => {
    await request(app).get(api(`/care-updates?status=pending_approval&sort=submittedAt:asc&limit=4&category=medication,vitals&startDate=2026-12-01&endDate=2026-12-24&patientId=${PATIENT}`)).set('Authorization', admin);
    expect(fakeDb.careUpdate.findMany.mock.calls[0]![0]).toMatchObject({
      where: {
        AND: [
          { status: 'pending_approval' },
          { patientId: PATIENT },
          { visitDate: { gte: new Date('2026-12-01T00:00:00Z') } },
          { visitDate: { lte: new Date('2026-12-24T00:00:00Z') } },
          { tasks: { some: { done: true, category: { in: ['medication', 'vitals'] } } } },
        ],
      },
      orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
      take: 4,
    });
  });
});

describe('alert references', () => {
  it('CN-YYMM-#### in IST, from the shared sequence', async () => {
    const tx = { $queryRaw: vi.fn(async () => [{ n: 42n }]) };
    // 31 Dec 2026 20:00 UTC = 1 Jan 2027 01:30 IST
    expect(await nextAlertReference(tx as never, 'CN', new Date('2026-12-31T20:00:00Z'))).toBe('CN-2701-0042');
    expect(concernTitle(`${'a'.repeat(130)}\nsecond line`)).toBe(`Concern: ${'a'.repeat(117)}…`);
  });
});

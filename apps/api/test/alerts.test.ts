import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';
import { ADMIN, ADMIN_QUIET, DOCTOR, FAMILY, OTHER_STAFF, PATIENT, RecordingStorage, STAFF, VISIT, api } from './helpers/care-update-fixtures';
import { ALERT, EM_PHOTO, alertRow, docFile } from './helpers/clinical-fixtures';

const writeAudit = vi.hoisted(() => vi.fn());
vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});
vi.mock('../src/common/audit', () => ({ writeAudit }));

const { fakeDb, resetFakeDb, outboxEvents, notifications } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { setStorage } = await import('../src/infra/storage/storage');
const { setPushProvider, wantsPush } = await import('../src/infra/push/push');
const { publishPending, setOutboxEmitter } = await import('../src/infra/outbox/publisher');

const { app } = createApp();
setStorage(new RecordingStorage());

const as = async (role: UserRole, userId: string) => `Bearer ${await signAccessToken({ userId, role, sessionId: '88888888-8888-4888-8888-888888888888' })}`;
const audits = () => writeAudit.mock.calls.map((c) => c[1] as { action: string; resource: string; changes?: Record<string, unknown> });
const sqlOf = (i: number) => (fakeDb.$queryRaw.mock.calls[i]![0] as unknown as TemplateStringsArray).join('?');

let admin: string;
let staff: string;
let otherStaff: string;
let family: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T04:30:00Z') });
  admin = await as('admin', ADMIN);
  staff = await as('caretaker', STAFF);
  otherStaff = await as('caretaker', OTHER_STAFF);
  family = await as('family', FAMILY);
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  resetFakeDb();
  writeAudit.mockReset();
  fakeDb.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => (strings.join('?').includes('nextval') ? [{ n: 7n }] : []));
});

const ADMINS = [
  { id: ADMIN, name: 'Kavya Admin', role: 'admin', notificationPreferences: {} },
  { id: ADMIN_QUIET, name: 'Quiet Admin', role: 'admin', notificationPreferences: { criticalAlerts: false } },
];

/* ───────────── Emergency ───────────── */

function mockEmergency(opts: { assigned?: boolean; photosBy?: string; doctor?: boolean } = {}) {
  fakeDb.patient.findFirst.mockImplementation(async (args: { where: { id: string; assignments?: { some: { staffId: string } } } }) =>
    (opts.assigned ?? true) && args.where.id === PATIENT && args.where.assignments?.some.staffId === STAFF ? { id: PATIENT, name: 'Lakshmi Devi' } : null,
  );
  fakeDb.upload.findFirst.mockImplementation(async (args: { where: { id: string; ownerId: string; context: { in: string[] } } }) =>
    args.where.ownerId === (opts.photosBy ?? STAFF) && args.where.context.in.includes('emergency_photo') ? docFile(args.where.id, 'emergency_photo') : null,
  );
  fakeDb.upload.updateMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) => ({ count: args.where.id.in.length }));
  fakeDb.user.findUniqueOrThrow.mockResolvedValue({ id: STAFF, name: 'Asha Nair', role: 'caretaker' });
  fakeDb.user.findMany.mockResolvedValue(ADMINS);
  fakeDb.patientAssignment.findFirst.mockResolvedValue(opts.doctor === false ? null : { staff: { id: DOCTOR, name: 'Meera Rao', role: 'doctor' } });
  fakeDb.alert.create.mockResolvedValue({ id: ALERT, createdAt: new Date('2026-12-24T04:30:00Z') });
}
const emergencyBody = (over: Record<string, unknown> = {}) => ({ patientId: PATIENT, visitId: null, severity: 'high', description: 'She slipped in the bathroom and hurt her wrist.', photoIds: [EM_PHOTO], location: { lat: 12.93, lng: 77.58 }, ...over });

describe('POST /alerts/emergency', () => {
  it('EM-YYMM-#### from the shared sequence; photos claimed; alert:new to admins + staff room (never family); admins notified first, then the doctor; response lists them in order', async () => {
    mockEmergency();
    const res = await request(app).post(api('/alerts/emergency')).set('Authorization', staff).send(emergencyBody());
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({
      alertId: ALERT,
      reference: 'EM-2612-0007',
      createdAt: '2026-12-24T04:30:00.000Z',
      notified: [
        { _id: ADMIN, name: 'Kavya Admin', role: 'admin' },
        { _id: ADMIN_QUIET, name: 'Quiet Admin', role: 'admin' },
        { _id: DOCTOR, name: 'Meera Rao', role: 'doctor' },
      ],
    });
    expect(sqlOf(0)).toContain("nextval('alert_reference_seq')");
    const created = (fakeDb.alert.create.mock.calls[0]![0] as unknown as { data: Record<string, unknown> }).data;
    expect(created).toMatchObject({ reference: 'EM-2612-0007', source: 'emergency', patientId: PATIENT, severity: 'high', title: 'Emergency reported', reportedById: STAFF, photos: { create: [{ uploadId: EM_PHOTO }] } });
    expect(fakeDb.upload.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [EM_PHOTO] }, attachedAt: null } }));
    expect(fakeDb.alertEvent.create).toHaveBeenCalledWith({ data: { alertId: ALERT, action: 'reported', actorId: STAFF, status: 'open' } });
    const alertNew = outboxEvents().filter(([e]) => e === 'alert:new');
    expect(alertNew).toEqual([['alert:new', expect.objectContaining({ to: ['role:admin', `patient:${PATIENT}:staff`], data: expect.objectContaining({ source: 'emergency', severity: 'high' }) })]]);
    expect(JSON.stringify(outboxEvents())).not.toContain(':family');
    // The quiet admin is notified too: emergencies ignore preferences.
    expect(notifications().map((n) => [n.recipientId, n.type])).toEqual([
      [ADMIN, 'emergency_reported'],
      [ADMIN_QUIET, 'emergency_reported'],
      [DOCTOR, 'emergency_reported'],
    ]);
    expect(notifications()[2]!.link).toBe(`emergency/${ALERT}`);
    expect(audits()[0]).toMatchObject({ action: 'create', resource: 'alert', changes: { source: 'emergency', photos: 1, location: { lat: 12.93, lng: 77.58 } } });
  });

  it('no doctor assigned: admins only', async () => {
    mockEmergency({ doctor: false });
    const res = await request(app).post(api('/alerts/emergency')).set('Authorization', staff).send(emergencyBody({ photoIds: [] }));
    expect(res.status).toBe(201);
    expect(res.body.data.notified.map((n: { role: string }) => n.role)).toEqual(['admin', 'admin']);
  });

  it('a patient not assigned to the reporter → 404', async () => {
    mockEmergency({ assigned: false });
    const res = await request(app).post(api('/alerts/emergency')).set('Authorization', staff).send(emergencyBody());
    expect(res.status).toBe(404);
    expect(fakeDb.alert.create).not.toHaveBeenCalled();
  });

  it("a photo uploaded by someone else → 400 photoIds 'emergency.photoMissing'", async () => {
    mockEmergency({ photosBy: OTHER_STAFF });
    const res = await request(app).post(api('/alerts/emergency')).set('Authorization', staff).send(emergencyBody());
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ photoIds: 'emergency.photoMissing' });
  });

  it("a visit that isn't the reporter's for this patient → 400 visitId", async () => {
    mockEmergency();
    const res = await request(app).post(api('/alerts/emergency')).set('Authorization', staff).send(emergencyBody({ visitId: VISIT }));
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ visitId: 'VALIDATION_ERROR' });
  });

  it('form rules from the shared schema', async () => {
    const res = await request(app).post(api('/alerts/emergency')).set('Authorization', staff).send({ patientId: '', severity: 'huge', description: 'short', photoIds: ['a', 'b', 'c', 'd', 'e', 'f'] });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ patientId: 'emergency.patient', severity: 'emergency.severity', description: 'emergency.description', photoIds: 'emergency.photos' });
    expect((await request(app).post(api('/alerts/emergency')).set('Authorization', family).send(emergencyBody())).status).toBe(403);
  });

  it('push: emergencies ignore preferences, and the publisher pushes admins first, then the doctor', async () => {
    expect(wantsPush('admin', { criticalAlerts: false }, 'emergency_reported')).toBe(true);
    expect(wantsPush('admin', { criticalAlerts: false }, 'concern_raised')).toBe(false);
    const sent: string[] = [];
    setPushProvider({ name: 'test', send: vi.fn(async (_t: unknown, m: { notificationId: string }) => (sent.push(m.notificationId), { invalidTokens: [] })) } as never);
    setOutboxEmitter(vi.fn());
    const N = (i: number) => `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${i}`;
    // Notification rows: two admins, then the doctor; each lookup returns a recipient with one device.
    fakeDb.notification.findUnique.mockImplementation(async (args: { where: { id: string } }) => ({
      id: args.where.id,
      type: 'emergency_reported',
      title: 'Emergency for Lakshmi Devi',
      body: 'EM-2612-0007',
      link: null,
      read: false,
      channelPush: true,
      recipient: { role: args.where.id === N(3) ? 'doctor' : 'admin', notificationPreferences: { criticalAlerts: false }, accountStatus: 'active', deviceTokens: [{ token: `t-${args.where.id}`, platform: 'android' }] },
    }));
    const row = (i: number, type: string, data: Record<string, unknown>) => ({ id: BigInt(i), event_id: `aaaaaaaa-aaaa-4aaa-8aaa-10000000000${i}`, event_type: type, payload: { to: ['x'], data }, created_at: new Date() });
    fakeDb.$queryRaw.mockResolvedValueOnce([row(1, 'alert:new', { alertId: ALERT }), row(2, 'notification:new', { _id: N(1) }), row(3, 'notification:new', { _id: N(2) }), row(4, 'notification:new', { _id: N(3) })]);
    await publishPending();
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent).toEqual([N(1), N(2), N(3)]);
    setOutboxEmitter(null);
    setPushProvider(undefined);
  });
});

/* ───────────── Admin list ───────────── */

describe('GET /alerts', () => {
  it('serializes the patient (age, plan, caretaker), reporter, assignee and timeline', async () => {
    fakeDb.alert.findMany.mockResolvedValue([alertRow()]);
    fakeDb.alert.count.mockResolvedValue(1);
    const res = await request(app).get(api('/alerts')).set('Authorization', admin);
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toEqual({
      _id: ALERT,
      patient: { _id: PATIENT, name: 'Lakshmi Devi', age: 78, gender: 'female', carePlan: 'Daily diabetes care', caretaker: 'Asha Nair' },
      severity: 'high',
      title: 'Emergency reported',
      description: 'She slipped in the bathroom and hurt her wrist.',
      reportedBy: { _id: STAFF, name: 'Asha Nair', role: 'caretaker' },
      assignedTo: null,
      status: 'open',
      createdAt: '2026-12-24T04:10:00.000Z',
      resolutionNotes: null,
      timeline: [{ action: 'reported', actor: 'Asha Nair', timestamp: '2026-12-24T04:10:00.000Z', status: 'open' }],
    });
  });

  it("status 'active' (and admin-web's 'open') = open, assigned, in progress; severity, search; severity:asc = most severe first", async () => {
    await request(app).get(api('/alerts?status=active&severity=critical&search=lakshmi&sort=severity:asc')).set('Authorization', admin);
    const args = fakeDb.alert.findMany.mock.calls[0]![0] as unknown as { where: { AND: unknown[] }; orderBy: unknown[] };
    expect(args.where.AND).toEqual([{ status: { in: ['open', 'assigned', 'in_progress'] } }, { severity: 'critical' }, expect.objectContaining({ OR: expect.any(Array) })]);
    expect(args.orderBy[0]).toEqual({ severity: 'desc' });
    await request(app).get(api('/alerts?status=open')).set('Authorization', admin);
    expect((fakeDb.alert.findMany.mock.calls[1]![0] as unknown as { where: { AND: unknown[] } }).where.AND).toEqual([{ status: { in: ['open', 'assigned', 'in_progress'] } }]);
    await request(app).get(api('/alerts?status=resolved&sort=patient:asc')).set('Authorization', admin);
    const third = fakeDb.alert.findMany.mock.calls[2]![0] as unknown as { where: { AND: unknown[] }; orderBy: unknown[] };
    expect(third.where.AND).toEqual([{ status: 'resolved' }]);
    expect(third.orderBy[0]).toEqual({ patient: { name: 'asc' } });
  });

  it('admin only (staff 403)', async () => {
    expect((await request(app).get(api('/alerts')).set('Authorization', staff)).status).toBe(403);
  });
});

/* ───────────── Staff detail ───────────── */

describe('GET /alerts/:id (staff)', () => {
  it('only an alert they reported or about a patient assigned to them; else 404', async () => {
    fakeDb.alert.findFirst.mockResolvedValue({
      id: ALERT,
      reference: 'EM-2612-0007',
      title: 'Emergency reported',
      description: 'She slipped',
      severity: 'high',
      status: 'open',
      createdAt: new Date('2026-12-24T04:10:00Z'),
      reportedBy: { name: 'Asha Nair', role: 'caretaker', mobile: '+919876500031' },
      patient: { id: PATIENT, name: 'Lakshmi Devi', addressStreet: '12, 4th Cross', addressArea: 'Jayanagar', addressCity: 'Bengaluru', addressPincode: '560041', addressLandmark: null },
    });
    const res = await request(app).get(api(`/alerts/${ALERT}`)).set('Authorization', staff);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ reference: 'EM-2612-0007', patient: { area: 'Jayanagar', address: '12, 4th Cross, Jayanagar, Bengaluru, 560041' }, reportedBy: { mobile: '+919876500031' } });
    expect((fakeDb.alert.findFirst.mock.calls[0]![0] as unknown as { where: unknown }).where).toEqual({ id: ALERT, OR: [{ reportedById: STAFF }, { patient: { assignments: { some: { staffId: STAFF, unassignedAt: null } } } }] });
    fakeDb.alert.findFirst.mockResolvedValue(null);
    expect((await request(app).get(api(`/alerts/${ALERT}`)).set('Authorization', otherStaff)).status).toBe(404);
  });
});

/* ───────────── Assign ───────────── */

describe('PUT /alerts/:id/assign', () => {
  it('open → assigned; alert event, audit, alert:status-changed (admins, staff room, assignee; never family); assignee and reporter notified', async () => {
    fakeDb.alert.findUnique.mockResolvedValueOnce(alertRow()).mockResolvedValue(alertRow({ status: 'assigned', assignedToId: DOCTOR, assignedTo: { id: DOCTOR, name: 'Meera Rao' } }));
    fakeDb.user.findFirst.mockResolvedValue({ id: DOCTOR, name: 'Meera Rao', role: 'doctor' });
    fakeDb.patient.findFirst.mockResolvedValue({ id: PATIENT });
    const res = await request(app).put(api(`/alerts/${ALERT}/assign`)).set('Authorization', admin).send({ assignedTo: DOCTOR, note: 'Please call the family' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'assigned', assignedTo: { _id: DOCTOR } });
    expect(sqlOf(0)).toContain('FROM alerts WHERE id = ?::uuid FOR UPDATE');
    expect(fakeDb.user.findFirst.mock.calls[0]![0]).toMatchObject({
      where: { id: DOCTOR, accountStatus: 'active', OR: [{ role: { in: ['admin', 'super_admin'] } }, { role: { in: ['doctor', 'nurse'] }, assignments: { some: { patientId: PATIENT, unassignedAt: null } } }] },
    });
    expect(fakeDb.alert.updateMany).toHaveBeenCalledWith({ where: { id: ALERT, version: 1 }, data: { assignedToId: DOCTOR, status: 'assigned', version: 2 } });
    expect(fakeDb.alertEvent.create).toHaveBeenCalledWith({ data: { alertId: ALERT, action: 'assigned', actorId: ADMIN, status: 'assigned', note: 'Assigned to Meera Rao — Please call the family' } });
    expect(audits()[0]).toMatchObject({ action: 'update', resource: 'alert' });
    expect(outboxEvents()).toEqual(expect.arrayContaining([['alert:status-changed', expect.objectContaining({ to: ['role:admin', `patient:${PATIENT}:staff`, `user:${DOCTOR}`], data: { alertId: ALERT, patientId: PATIENT, status: 'assigned' } })]]));
    expect(JSON.stringify(outboxEvents())).not.toContain(':family');
    expect(notifications().map((n) => [n.recipientId, n.type, n.link])).toEqual([
      [DOCTOR, 'emergency_assigned', `emergency/${ALERT}`],
      [STAFF, 'emergency_assigned', `emergency/${ALERT}`],
    ]);
  });

  it('GET /alerts/:id/assignees: active admins first, then doctors and nurses on this patient (the same rule assign uses)', async () => {
    fakeDb.alert.findUnique.mockResolvedValue({ patientId: PATIENT });
    fakeDb.user.findMany.mockResolvedValue([
      { id: DOCTOR, name: 'Meera Rao', role: 'doctor' },
      { id: ADMIN, name: 'Kavya Admin', role: 'admin' },
      { id: OTHER_STAFF, name: 'Nisha Nurse', role: 'nurse' },
    ]);
    const res = await request(app).get(api(`/alerts/${ALERT}/assignees`)).set('Authorization', admin);
    expect(res.status).toBe(200);
    expect(res.body.data.map((u: { role: string }) => u.role)).toEqual(['admin', 'doctor', 'nurse']);
    expect((fakeDb.user.findMany.mock.calls[0]![0] as unknown as { where: unknown }).where).toEqual({
      accountStatus: 'active',
      OR: [{ role: { in: ['admin', 'super_admin'] } }, { role: { in: ['doctor', 'nurse'] }, assignments: { some: { patientId: PATIENT, unassignedAt: null } } }],
    });
    fakeDb.alert.findUnique.mockResolvedValue(null);
    expect((await request(app).get(api(`/alerts/${ALERT}/assignees`)).set('Authorization', admin)).status).toBe(404);
    expect((await request(app).get(api(`/alerts/${ALERT}/assignees`)).set('Authorization', staff)).status).toBe(403);
  });

  it("a caretaker, or a doctor not on this patient's team → 400 assignedTo 'alert.assignee'", async () => {
    fakeDb.alert.findUnique.mockResolvedValue(alertRow());
    fakeDb.user.findFirst.mockResolvedValue(null); // the where (admins, or doctors/nurses assigned here) matches nobody
    const res = await request(app).put(api(`/alerts/${ALERT}/assign`)).set('Authorization', admin).send({ assignedTo: STAFF });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ assignedTo: 'alert.assignee' });
    expect(fakeDb.alert.updateMany).not.toHaveBeenCalled();
  });

  it("an inactive or family user → 400 assignedTo 'alert.assignee'", async () => {
    fakeDb.alert.findUnique.mockResolvedValue(alertRow());
    const res = await request(app).put(api(`/alerts/${ALERT}/assign`)).set('Authorization', admin).send({ assignedTo: FAMILY });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ assignedTo: 'alert.assignee' });
  });

  it('a resolved alert cannot be reassigned (409 CONFLICT)', async () => {
    fakeDb.alert.findUnique.mockResolvedValue(alertRow({ status: 'resolved', resolutionNotes: 'Doctor visited, wrist strapped' }));
    fakeDb.user.findFirst.mockResolvedValue({ id: DOCTOR, name: 'Meera Rao', role: 'doctor' });
    const res = await request(app).put(api(`/alerts/${ALERT}/assign`)).set('Authorization', admin).send({ assignedTo: DOCTOR });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });
});

/* ───────────── Status ───────────── */

describe('PUT /alerts/:id/status', () => {
  const put = (body: Record<string, unknown>) => request(app).put(api(`/alerts/${ALERT}/status`)).set('Authorization', admin).send(body);

  it.each([
    ['open', 'in_progress'],
    ['assigned', 'in_progress'],
    ['resolved', 'closed'],
  ] as const)('%s → %s is allowed', async (from, to) => {
    fakeDb.alert.findUnique.mockResolvedValue(alertRow({ status: from, assignedToId: DOCTOR, resolutionNotes: from === 'resolved' ? 'Doctor visited, wrist strapped' : null }));
    const res = await put({ status: to });
    expect(res.status).toBe(200);
    expect(fakeDb.alert.updateMany).toHaveBeenCalledWith({ where: { id: ALERT, status: from, version: 1 }, data: expect.objectContaining({ status: to, version: 2 }) });
    expect(fakeDb.alertEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'status_changed', status: to, actorId: ADMIN }) });
    expect(audits()[0]).toMatchObject({ action: 'status_change', resource: 'alert', changes: { status: { from, to } } });
    expect(outboxEvents().find(([e]) => e === 'alert:status-changed')![1].to).toEqual(['role:admin', `patient:${PATIENT}:staff`, `user:${DOCTOR}`]);
  });

  it.each([
    ['open', 'resolved'],
    ['open', 'closed'],
    ['in_progress', 'open'],
    ['resolved', 'in_progress'],
    ['closed', 'open'],
    ['in_progress', 'in_progress'],
  ] as const)('an illegal move %s → %s → 409 CONFLICT, nothing written', async (from, to) => {
    fakeDb.alert.findUnique.mockResolvedValue(alertRow({ status: from, resolutionNotes: 'Doctor visited, wrist strapped' }));
    const res = await put({ status: to, resolutionNotes: 'Doctor visited, wrist strapped' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', details: { from, to } });
    expect(fakeDb.alert.updateMany).not.toHaveBeenCalled();
    expect(fakeDb.alertEvent.create).not.toHaveBeenCalled();
    expect(outboxEvents()).toEqual([]);
  });

  it("resolving without notes (or with fewer than 10 characters) → 400 resolutionNotes 'alert.resolutionRequired'", async () => {
    fakeDb.alert.findUnique.mockResolvedValue(alertRow({ status: 'in_progress' }));
    for (const notes of [undefined, '   ', 'ok done']) {
      const res = await put({ status: 'resolved', resolutionNotes: notes });
      expect(res.status).toBe(400);
      expect(res.body.error.fieldErrors).toEqual({ resolutionNotes: 'alert.resolutionRequired' });
    }
    expect(fakeDb.alert.updateMany).not.toHaveBeenCalled();
  });

  it('in_progress → resolved stores the notes and resolver; concern_resolved to the reporter', async () => {
    fakeDb.alert.findUnique.mockResolvedValueOnce(alertRow({ status: 'in_progress', source: 'concern', reference: 'CN-2612-0003', title: 'Concern: Swelling in the left ankle' })).mockResolvedValue(alertRow({ status: 'resolved' }));
    const res = await put({ status: 'resolved', resolutionNotes: 'Doctor visited; mild sprain, ice and rest advised.' });
    expect(res.status).toBe(200);
    expect(fakeDb.alert.updateMany).toHaveBeenCalledWith({
      where: { id: ALERT, status: 'in_progress', version: 1 },
      data: { status: 'resolved', version: 2, resolutionNotes: 'Doctor visited; mild sprain, ice and rest advised.', resolvedById: ADMIN, resolvedAt: expect.any(Date) },
    });
    expect(fakeDb.alertEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ status: 'resolved', note: 'Doctor visited; mild sprain, ice and rest advised.' }) });
    expect(notifications()).toEqual([expect.objectContaining({ recipientId: STAFF, type: 'concern_resolved', title: 'Concern resolved — Lakshmi Devi' })]);
  });

  it("'assigned' through the status endpoint needs an assignee", async () => {
    fakeDb.alert.findUnique.mockResolvedValue(alertRow());
    const res = await put({ status: 'assigned' });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ assignedTo: 'alert.assignee' });
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';
import { ADMIN, D, DOCTOR, FAMILY, PATIENT, RecordingStorage, STAFF, T, VISIT, api } from './helpers/care-update-fixtures';
import { ALERT, OTHER_DOCTOR, RECORD, RECORD_FILE, docFile, recordRow } from './helpers/clinical-fixtures';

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

const { app } = createApp();
const storage = new RecordingStorage();
setStorage(storage);

const as = async (role: UserRole, userId: string) => `Bearer ${await signAccessToken({ userId, role, sessionId: '88888888-8888-4888-8888-888888888888' })}`;
const audits = () => writeAudit.mock.calls.map((c) => c[1] as { action: string; resource: string; resourceId: string; changes?: Record<string, unknown> });

let admin: string;
let doctor: string;
let staff: string;
let family: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T04:30:00Z') });
  admin = await as('admin', ADMIN);
  doctor = await as('doctor', DOCTOR);
  staff = await as('caretaker', STAFF);
  family = await as('family', FAMILY);
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  resetFakeDb();
  writeAudit.mockReset();
  storage.signed.length = 0;
});

function mockUploads(owner: string, context: string) {
  fakeDb.upload.findFirst.mockImplementation(async (args: { where: { id: string; ownerId: string; context: { in: string[] } } }) =>
    args.where.ownerId === owner && args.where.context.in.includes(context) ? docFile(args.where.id, context) : null,
  );
  fakeDb.upload.updateMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) => ({ count: args.where.id.in.length }));
}

/* ───────────── Medical records ───────────── */

describe('POST /medical-records (admin)', () => {
  const body = (over: Record<string, unknown> = {}) => ({ patientId: PATIENT, title: 'HbA1c report, December', type: 'lab_report', fileId: RECORD_FILE, ...over });

  it('creates and publishes at once: file claimed, audit, record:published to the family room only, family notified (preference on)', async () => {
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT });
    mockUploads(ADMIN, 'medical_record');
    fakeDb.medicalRecord.create.mockResolvedValue(recordRow());
    fakeDb.user.findMany.mockResolvedValue([{ id: FAMILY, notificationPreferences: {} }]);
    const res = await request(app).post(api('/medical-records')).set('Authorization', admin).send(body());
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ _id: RECORD, title: 'HbA1c report, December', type: 'lab_report', uploadedBy: { _id: ADMIN, name: 'Kavya Admin', role: 'admin' }, fileName: 'hba1c.pdf', fileType: 'application/pdf', fileSize: 51200, uploadDate: '2026-12-24T06:00:00.000Z' });
    expect((fakeDb.medicalRecord.create.mock.calls[0]![0] as unknown as { data: unknown }).data).toEqual({ patientId: PATIENT, title: 'HbA1c report, December', type: 'lab_report', uploadId: RECORD_FILE, uploadedById: ADMIN });
    expect(outboxEvents().filter(([e]) => e === 'record:published')).toEqual([['record:published', expect.objectContaining({ to: [`patient:${PATIENT}:family`], data: { recordId: RECORD, patientId: PATIENT } })]]);
    expect(notifications()).toEqual([expect.objectContaining({ recipientId: FAMILY, type: 'record_published', title: 'New document for Lakshmi Devi', body: 'HbA1c report, December', link: '/records' })]);
    expect(audits()[0]).toMatchObject({ action: 'create', resource: 'medical_record', resourceId: RECORD });
  });

  it('family preference off: the event, no notification', async () => {
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT });
    mockUploads(ADMIN, 'medical_record');
    fakeDb.medicalRecord.create.mockResolvedValue(recordRow());
    fakeDb.user.findMany.mockResolvedValue([{ id: FAMILY, notificationPreferences: { prescriptions: false } }]);
    expect((await request(app).post(api('/medical-records')).set('Authorization', admin).send(body())).status).toBe(201);
    expect(notifications()).toEqual([]);
    expect(outboxEvents().map(([e]) => e)).toContain('record:published');
  });

  it('validation keys; unknown patient 404; a file someone else uploaded → 400 fileId', async () => {
    const bad = await request(app).post(api('/medical-records')).set('Authorization', admin).send({ patientId: PATIENT, title: 'x', type: 'xray', fileId: '' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fieldErrors).toEqual({ title: 'record.title', type: 'record.type', fileId: 'upload.required' });
    expect((await request(app).post(api('/medical-records')).set('Authorization', admin).send(body())).status).toBe(404);
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT });
    mockUploads(DOCTOR, 'medical_record');
    const other = await request(app).post(api('/medical-records')).set('Authorization', admin).send(body());
    expect(other.status).toBe(400);
    expect(other.body.error.fieldErrors).toEqual({ fileId: 'upload.required' });
    expect(fakeDb.medicalRecord.create).not.toHaveBeenCalled();
  });

  it('admin only (doctor and family 403)', async () => {
    expect((await request(app).post(api('/medical-records')).set('Authorization', doctor).send(body())).status).toBe(403);
    expect((await request(app).post(api('/medical-records')).set('Authorization', family).send(body())).status).toBe(403);
  });
});

describe('GET /medical-records and download (admin)', () => {
  it('admin: patientId required (unknown → 404); archived never listed', async () => {
    expect((await request(app).get(api('/medical-records')).set('Authorization', admin)).status).toBe(404);
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT });
    fakeDb.medicalRecord.findMany.mockResolvedValue([recordRow(), recordRow({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2', status: 'archived' })]);
    fakeDb.medicalRecord.count.mockResolvedValue(1);
    const res = await request(app).get(api(`/medical-records?patientId=${PATIENT}&type=lab_report`)).set('Authorization', admin);
    expect(res.status).toBe(200);
    expect(res.body.data.map((r: { _id: string }) => r._id)).toEqual([RECORD]);
    const where = (fakeDb.medicalRecord.findMany.mock.calls[0]![0] as unknown as { where: { AND: unknown[] } }).where;
    expect(where.AND).toEqual([{ status: 'approved' }, { patientId: PATIENT }, { type: 'lab_report' }]);
  });

  it('admin download: signed URL and an audit row (download)', async () => {
    fakeDb.medicalRecord.findFirst.mockResolvedValue(recordRow());
    const res = await request(app).get(api(`/medical-records/${RECORD}/download`)).set('Authorization', admin);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ signedUrl: expect.stringContaining(RECORD_FILE), fileName: 'hba1c.pdf', contentType: 'application/pdf' });
    expect(audits()).toEqual([expect.objectContaining({ action: 'download', resource: 'medical_record', resourceId: RECORD })]);
  });
});

/* ───────────── Doctor visits ───────────── */

describe('POST /doctor-visits', () => {
  const body = (over: Record<string, unknown> = {}) => ({ patientId: PATIENT, visitAt: '2026-12-24T04:00:00.000Z', reason: 'BP follow-up', notes: 'BP 138/86 after rest. Continue amlodipine, review in a week.', followUpDate: '2026-12-31', attachmentIds: [RECORD_FILE], ...over });
  const assigned = (doctorId: string) =>
    fakeDb.patient.findFirst.mockImplementation(async (args: { where: { assignments?: { some: { staffId: string } } } }) => (args.where.assignments?.some.staffId === doctorId ? { id: PATIENT, name: 'Lakshmi Devi' } : null));

  it('records the visit for an assigned patient: attachments claimed, audit (doctor_visit), nobody notified; returns DoctorVisitRecord', async () => {
    assigned(DOCTOR);
    mockUploads(DOCTOR, 'doctor_visit_attachment');
    fakeDb.doctorVisitRecord.create.mockResolvedValue({ id: VISIT });
    fakeDb.doctorVisitRecord.findUnique.mockResolvedValue({
      id: VISIT,
      visitAt: new Date('2026-12-24T04:00:00Z'),
      reason: 'BP follow-up',
      notes: 'BP 138/86 after rest. Continue amlodipine, review in a week.',
      followUpDate: D('2026-12-31'),
      createdAt: new Date('2026-12-24T04:30:00Z'),
      patient: { id: PATIENT, name: 'Lakshmi Devi' },
      doctor: { id: DOCTOR, name: 'Meera Rao' },
      attachments: [{ upload: { id: RECORD_FILE, storageKey: 'k', mimeType: 'application/pdf', fileName: 'ecg.pdf' } }],
    });
    const res = await request(app).post(api('/doctor-visits')).set('Authorization', doctor).send(body());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ _id: VISIT, patient: { _id: PATIENT }, doctor: { _id: DOCTOR }, followUpDate: '2026-12-31', attachments: [{ _id: RECORD_FILE, name: 'ecg.pdf', type: 'application/pdf' }] });
    expect((fakeDb.doctorVisitRecord.create.mock.calls[0]![0] as unknown as { data: Record<string, unknown> }).data).toMatchObject({ patientId: PATIENT, doctorId: DOCTOR, attachments: { create: [{ uploadId: RECORD_FILE }] } });
    expect(audits()[0]).toMatchObject({ action: 'create', resource: 'doctor_visit', resourceId: VISIT });
    expect(notifications()).toEqual([]);
    expect(outboxEvents()).toEqual([]);
  });

  it('an unassigned patient → 404', async () => {
    assigned(OTHER_DOCTOR);
    expect((await request(app).post(api('/doctor-visits')).set('Authorization', doctor).send(body())).status).toBe(404);
  });

  it("rules: follow-up after the visit day (IST), not in the future, attachments by the doctor only", async () => {
    const after = await request(app).post(api('/doctor-visits')).set('Authorization', doctor).send(body({ followUpDate: '2026-12-24' }));
    expect(after.body.error.fieldErrors).toEqual({ followUpDate: 'doctorVisit.followUpAfter' });
    const future = await request(app).post(api('/doctor-visits')).set('Authorization', doctor).send(body({ visitAt: '2026-12-24T06:00:00.000Z' }));
    expect(future.body.error.fieldErrors).toEqual({ visitAt: 'doctorVisit.future' });
    assigned(DOCTOR);
    mockUploads(OTHER_DOCTOR, 'doctor_visit_attachment');
    const other = await request(app).post(api('/doctor-visits')).set('Authorization', doctor).send(body());
    expect(other.status).toBe(400);
    expect(other.body.error.fieldErrors).toEqual({ attachmentIds: 'doctorVisit.attachmentMissing' });
    expect((await request(app).post(api('/doctor-visits')).set('Authorization', staff).send(body())).status).toBe(403);
  });
});

/* ───────────── /doctor/home ───────────── */

describe('GET /doctor/home', () => {
  it("open emergencies of assigned patients, today's and upcoming own visits, prescription counts, unread", async () => {
    const patient = { id: PATIENT, name: 'Lakshmi Devi', addressArea: 'Jayanagar', addressCity: 'Bengaluru' };
    fakeDb.alert.findMany.mockResolvedValue([{ id: ALERT, title: 'Emergency reported', createdAt: new Date('2026-12-24T04:10:00Z'), patient, reportedBy: { id: STAFF, name: 'Asha Nair', role: 'caretaker', mobile: '+919876500031' } }]);
    fakeDb.visit.findMany
      .mockResolvedValueOnce([{ id: VISIT, date: D('2026-12-24'), startTime: T('11:30'), internalNotes: 'Review left-arm redness', patient }])
      .mockResolvedValueOnce([{ id: 'v2', date: D('2026-12-26'), startTime: T('10:00'), internalNotes: null, patient }]);
    fakeDb.prescription.count.mockResolvedValueOnce(4).mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    fakeDb.conversationParticipant.aggregate.mockResolvedValue({ _sum: { unreadCount: 3 } });
    fakeDb.notification.count.mockResolvedValue(5);
    const res = await request(app).get(api('/doctor/home')).set('Authorization', doctor);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      openEmergencies: [{ _id: ALERT, patient: { _id: PATIENT, name: 'Lakshmi Devi', area: 'Jayanagar' }, reportedBy: { _id: STAFF, name: 'Asha Nair', role: 'caretaker', mobile: '+919876500031' }, createdAt: '2026-12-24T04:10:00.000Z', title: 'Emergency reported' }],
      todayVisits: [{ _id: VISIT, patient: { _id: PATIENT, name: 'Lakshmi Devi', area: 'Jayanagar' }, at: '2026-12-24T06:00:00.000Z', reason: 'Review left-arm redness' }],
      upcoming: [{ _id: 'v2', patient: { _id: PATIENT, name: 'Lakshmi Devi' }, at: '2026-12-26T04:30:00.000Z', reason: '' }],
      prescriptions: { thisMonth: 4, pending: 1, needsCorrection: 2 },
      unread: { messages: 3, notifications: 5 },
    });
    const em = fakeDb.alert.findMany.mock.calls[0]![0] as unknown as { where: unknown };
    expect(em.where).toEqual({ source: 'emergency', status: { in: ['open', 'assigned', 'in_progress'] }, patient: { assignments: { some: { staffId: DOCTOR, unassignedAt: null } } } });
    // This IST month, as instants: 1 Dec 00:00 IST = 30 Nov 18:30Z.
    expect(fakeDb.prescription.count.mock.calls[0]![0]).toEqual({ where: { doctorId: DOCTOR, createdAt: { gte: new Date('2026-11-30T18:30:00Z'), lt: new Date('2026-12-31T18:30:00Z') } } });
  });

  it('doctors only (caretaker 403)', async () => {
    expect((await request(app).get(api('/doctor/home')).set('Authorization', staff)).status).toBe(403);
  });
});

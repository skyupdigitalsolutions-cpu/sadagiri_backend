import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';
import { ADMIN, ADMIN_QUIET, DOCTOR, FAMILY, PATIENT, RecordingStorage, STAFF, api } from './helpers/care-update-fixtures';
import { OTHER_DOCTOR, RX, RX_FILE, RX_FILE_2, RX_REJECT_REASON, docFile, rxApproved, rxRejected, rxRow } from './helpers/clinical-fixtures';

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
const sqlOf = (i: number) => (fakeDb.$queryRaw.mock.calls[i]![0] as unknown as TemplateStringsArray).join('?');

let admin: string;
let doctor: string;
let otherDoctor: string;
let staff: string;
let family: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T04:30:00Z') });
  admin = await as('admin', ADMIN);
  doctor = await as('doctor', DOCTOR);
  otherDoctor = await as('doctor', OTHER_DOCTOR);
  staff = await as('caretaker', STAFF);
  family = await as('family', FAMILY);
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  resetFakeDb();
  writeAudit.mockReset();
  storage.signed.length = 0;
  mockPeople();
});

/** recipients.admins / recipients.family (both user.findMany), told apart by the role filter. */
function mockPeople(opts: { familyPrefs?: Record<string, boolean> } = {}) {
  fakeDb.user.findMany.mockImplementation(async (args: { where: { role: unknown } }) =>
    args.where.role === 'family'
      ? [{ id: FAMILY, notificationPreferences: opts.familyPrefs ?? {} }]
      : [
          { id: ADMIN, name: 'Kavya Admin', role: 'admin', notificationPreferences: {} },
          { id: ADMIN_QUIET, name: 'Quiet Admin', role: 'admin', notificationPreferences: { prescriptions: false } },
        ],
  );
}

/** Upload claims: only uploads owned by `owner` with the prescription context exist. */
function mockUploads(owner: string, context = 'prescription') {
  fakeDb.upload.findFirst.mockImplementation(async (args: { where: { id: string; ownerId: string; context: { in: string[] } } }) =>
    args.where.ownerId === owner && args.where.context.in.includes(context) ? docFile(args.where.id, context) : null,
  );
  fakeDb.upload.updateMany.mockImplementation(async (args: { where: { id: string | { in: string[] } } }) => ({ count: typeof args.where.id === 'string' ? 1 : args.where.id.in.length }));
}

/** A doctor assigned to PATIENT (patient.findFirst with assignedTo(DOCTOR)). */
function mockAssigned(doctorId = DOCTOR, trusted = false) {
  fakeDb.patient.findFirst.mockImplementation(async (args: { where: { id: string; assignments?: { some: { staffId: string } } } }) =>
    args.where.id === PATIENT && args.where.assignments?.some.staffId === doctorId ? { id: PATIENT } : null,
  );
  fakeDb.user.findUnique.mockResolvedValue({ id: doctorId, trustedPrescriber: trusted });
}

const body = (over: Record<string, unknown> = {}) => ({ patientId: PATIENT, prescribedOn: '2026-12-23', fileId: RX_FILE, medicationDetails: 'Metformin 500 mg twice daily after food for 30 days', ...over });

describe('POST /prescriptions (doctor)', () => {
  it('assigned, not trusted: pending; file claimed and attached; prescription:submitted to admins; admins with the preference notified', async () => {
    mockAssigned();
    mockUploads(DOCTOR);
    fakeDb.prescription.create.mockResolvedValue(rxRow({ medicines: [], medicationDetails: body().medicationDetails }));
    fakeDb.prescription.findFirst.mockResolvedValue(rxRow({ medicines: [], medicationDetails: body().medicationDetails }));
    const res = await request(app).post(api('/prescriptions')).set('Authorization', doctor).send(body());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ _id: RX, status: 'pending', publishedDirectly: false, version: 1, medicationDetails: body().medicationDetails, fileName: 'rx-lakshmi.pdf' });
    expect(res.body.data.fileUrl).toContain(RX_FILE); // the doctor's own copy is signed
    const created = fakeDb.prescription.create.mock.calls[0]![0] as unknown as { data: Record<string, unknown> };
    expect(created.data).toMatchObject({ patientId: PATIENT, doctorId: DOCTOR, uploadedById: DOCTOR, uploadId: RX_FILE, status: 'pending', publishedDirectly: false, medicines: [] });
    expect(created.data).not.toHaveProperty('reviewedById');
    expect(fakeDb.upload.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [RX_FILE] }, attachedAt: null } }));
    expect(outboxEvents().filter(([e]) => e.startsWith('prescription:'))).toEqual([['prescription:submitted', expect.objectContaining({ to: ['role:admin'] })]]);
    expect(notifications().map((n) => [n.recipientId, n.type])).toEqual([[ADMIN, 'prescription_submitted']]);
    expect(audits()[0]).toMatchObject({ action: 'create', resource: 'prescription', changes: { status: 'pending', publishedDirectly: false } });
  });

  it('a trusted prescriber publishes directly: approved, prescription:approved to the doctor and the family room, family notified; no doctor notice', async () => {
    mockAssigned(DOCTOR, true);
    mockUploads(DOCTOR);
    fakeDb.prescription.create.mockResolvedValue(rxApproved({ publishedDirectly: true, reviewedAt: null, reviewedBy: null }));
    fakeDb.prescription.findFirst.mockResolvedValue(rxApproved({ publishedDirectly: true, reviewedAt: null, reviewedBy: null }));
    const res = await request(app).post(api('/prescriptions')).set('Authorization', doctor).send(body());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: 'approved', publishedDirectly: true, review: null });
    expect((fakeDb.prescription.create.mock.calls[0]![0] as unknown as { data: Record<string, unknown> }).data).toMatchObject({ status: 'approved', publishedDirectly: true });
    expect(outboxEvents().filter(([e]) => e.startsWith('prescription:'))).toEqual([['prescription:approved', expect.objectContaining({ to: [`user:${DOCTOR}`, `patient:${PATIENT}:family`] })]]);
    expect(notifications().map((n) => [n.recipientId, n.type, n.title, n.body])).toEqual([[FAMILY, 'prescription_approved', 'New prescription', 'Dr. Meera Rao issued a prescription']]);
  });

  it('a doctor uploading for a patient not assigned to them → 404, nothing written', async () => {
    mockAssigned(OTHER_DOCTOR);
    mockUploads(DOCTOR);
    const res = await request(app).post(api('/prescriptions')).set('Authorization', doctor).send(body());
    expect(res.status).toBe(404);
    expect(fakeDb.prescription.create).not.toHaveBeenCalled();
    expect(outboxEvents()).toEqual([]);
  });

  it("a file uploaded by someone else (or already attached) → 400 fileId 'rx.file'", async () => {
    mockAssigned();
    mockUploads(OTHER_DOCTOR);
    const res = await request(app).post(api('/prescriptions')).set('Authorization', doctor).send(body());
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ fileId: 'rx.file' });
    expect(fakeDb.prescription.create).not.toHaveBeenCalled();
  });

  it('form rules: medicines or details required, details 10–2000, date not in the future (IST), file required', async () => {
    mockAssigned();
    const none = await request(app).post(api('/prescriptions')).set('Authorization', doctor).send(body({ medicationDetails: '' }));
    expect(none.status).toBe(400);
    expect(none.body.error.fieldErrors).toEqual({ medicines: 'rx.medicines' });
    const short = await request(app).post(api('/prescriptions')).set('Authorization', doctor).send(body({ medicationDetails: 'too short' }));
    expect(short.body.error.fieldErrors).toMatchObject({ medicationDetails: 'rx.details' });
    const future = await request(app).post(api('/prescriptions')).set('Authorization', doctor).send(body({ prescribedOn: '2026-12-25' }));
    expect(future.body.error.fieldErrors).toEqual({ prescribedOn: 'rx.dateFuture' });
    const noFile = await request(app).post(api('/prescriptions')).set('Authorization', doctor).send(body({ fileId: '' }));
    expect(noFile.body.error.fieldErrors).toEqual({ fileId: 'rx.file' });
    const noName = await request(app).post(api('/prescriptions')).set('Authorization', doctor).send(body({ medicationDetails: undefined, medicines: [{ name: ' ', dosage: '1' }] }));
    expect(noName.body.error.fieldErrors).toMatchObject({ 'medicines.0.name': 'rx.medicine' });
  });

  it('caretakers and families cannot upload (403)', async () => {
    expect((await request(app).post(api('/prescriptions')).set('Authorization', staff).send(body())).status).toBe(403);
    expect((await request(app).post(api('/prescriptions')).set('Authorization', family).send(body())).status).toBe(403);
  });
});

describe('POST /prescriptions (admin)', () => {
  it('publishes at once for the named doctor, with the admin as reviewer; family notified', async () => {
    fakeDb.user.findFirst.mockResolvedValue({ id: DOCTOR, trustedPrescriber: false });
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT });
    mockUploads(ADMIN);
    fakeDb.prescription.create.mockResolvedValue(rxApproved({ publishedDirectly: true, uploadedBy: { id: ADMIN, name: 'Kavya Admin', role: 'admin' } }));
    fakeDb.prescription.findFirst.mockResolvedValue(rxApproved({ publishedDirectly: true, uploadedBy: { id: ADMIN, name: 'Kavya Admin', role: 'admin' } }));
    const res = await request(app)
      .post(api('/prescriptions'))
      .set('Authorization', admin)
      .send(body({ doctorId: DOCTOR, medicationDetails: undefined, medicines: [{ name: 'Metformin 500 mg', dosage: '', frequency: '', duration: '' }] }));
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: 'approved', uploadedBy: { role: 'admin' }, review: { reviewer: { _id: ADMIN } }, fileUrl: '' });
    expect(res.body.data).not.toHaveProperty('medicationDetails');
    expect((fakeDb.prescription.create.mock.calls[0]![0] as unknown as { data: Record<string, unknown> }).data).toMatchObject({ doctorId: DOCTOR, uploadedById: ADMIN, status: 'approved', publishedDirectly: true, reviewedById: ADMIN });
    expect(fakeDb.user.findFirst.mock.calls[0]![0]).toMatchObject({ where: { id: DOCTOR, role: 'doctor', accountStatus: 'active' } });
    expect(outboxEvents().map(([e]) => e)).toContain('prescription:approved');
    expect(notifications().map((n) => n.recipientId)).toEqual([FAMILY]);
  });

  it("no (or not a) doctor → 400 doctorId 'rx.doctor'", async () => {
    const res = await request(app).post(api('/prescriptions')).set('Authorization', admin).send(body());
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ doctorId: 'rx.doctor' });
  });

  it('family preference off: no family notification, the event still goes to the room', async () => {
    mockPeople({ familyPrefs: { prescriptions: false } });
    fakeDb.user.findFirst.mockResolvedValue({ id: DOCTOR, trustedPrescriber: false });
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT });
    mockUploads(ADMIN);
    fakeDb.prescription.create.mockResolvedValue(rxApproved());
    fakeDb.prescription.findFirst.mockResolvedValue(rxApproved());
    expect((await request(app).post(api('/prescriptions')).set('Authorization', admin).send(body({ doctorId: DOCTOR }))).status).toBe(201);
    expect(notifications()).toEqual([]);
    expect(outboxEvents().find(([e]) => e === 'prescription:approved')![1].to).toContain(`patient:${PATIENT}:family`);
  });
});

describe('approve / reject', () => {
  it('approve: FOR UPDATE, guarded update, approval record (prescription, version), audit, events to doctor + family, doctor and family notified', async () => {
    fakeDb.prescription.findFirst.mockResolvedValueOnce(rxRow()).mockResolvedValue(rxApproved());
    const res = await request(app).post(api(`/prescriptions/${RX}/approve`)).set('Authorization', admin);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'approved', review: { reviewer: { _id: ADMIN } } });
    expect(sqlOf(0)).toContain('FROM prescriptions WHERE id = ?::uuid FOR UPDATE');
    expect(fakeDb.prescription.updateMany).toHaveBeenCalledWith({ where: { id: RX, status: 'pending', version: 1 }, data: expect.objectContaining({ status: 'approved', reviewedById: ADMIN }) });
    expect(fakeDb.approvalRecord.create).toHaveBeenCalledWith({ data: expect.objectContaining({ subjectType: 'prescription', subjectId: RX, decision: 'approved', version: 1, decidedById: ADMIN }) });
    expect(audits()[0]).toMatchObject({ action: 'approve', resource: 'prescription', resourceId: RX });
    expect(outboxEvents().filter(([e]) => e.startsWith('prescription:'))).toEqual([['prescription:approved', expect.objectContaining({ to: [`user:${DOCTOR}`, `patient:${PATIENT}:family`] })]]);
    expect(notifications().map((n) => [n.recipientId, n.type])).toEqual([
      [DOCTOR, 'prescription_approved'],
      [FAMILY, 'prescription_approved'],
    ]);
  });

  it('approving twice → 409 ALREADY_PROCESSED, nothing written', async () => {
    fakeDb.prescription.findFirst.mockResolvedValue(rxApproved());
    const res = await request(app).post(api(`/prescriptions/${RX}/approve`)).set('Authorization', admin);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALREADY_PROCESSED');
    expect(fakeDb.prescription.updateMany).not.toHaveBeenCalled();
    expect(fakeDb.approvalRecord.create).not.toHaveBeenCalled();
    expect(outboxEvents()).toEqual([]);
  });

  it('a lost race (guarded update changes nothing) → ALREADY_PROCESSED', async () => {
    fakeDb.prescription.findFirst.mockResolvedValue(rxRow());
    fakeDb.prescription.updateMany.mockResolvedValue({ count: 0 });
    const res = await request(app).post(api(`/prescriptions/${RX}/approve`)).set('Authorization', admin);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALREADY_PROCESSED');
  });

  it("reject needs a reason of 10+ characters ('reject.reasonShort')", async () => {
    const res = await request(app).post(api(`/prescriptions/${RX}/reject`)).set('Authorization', admin).send({ reason: 'no' });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ reason: 'reject.reasonShort' });
  });

  it('reject: reason stored and recorded; prescription:rejected to the doctor only; the doctor is notified with the reason; never the family', async () => {
    fakeDb.prescription.findFirst.mockResolvedValueOnce(rxRow()).mockResolvedValue(rxRejected());
    const res = await request(app).post(api(`/prescriptions/${RX}/reject`)).set('Authorization', admin).send({ reason: RX_REJECT_REASON });
    expect(res.status).toBe(200);
    expect(res.body.data.review).toMatchObject({ reason: RX_REJECT_REASON });
    expect(fakeDb.prescription.updateMany).toHaveBeenCalledWith({ where: { id: RX, status: 'pending', version: 1 }, data: expect.objectContaining({ status: 'rejected', rejectionReason: RX_REJECT_REASON }) });
    expect(fakeDb.approvalRecord.create).toHaveBeenCalledWith({ data: expect.objectContaining({ subjectType: 'prescription', decision: 'rejected', reason: RX_REJECT_REASON }) });
    const events = outboxEvents().filter(([e]) => e.startsWith('prescription:'));
    expect(events).toEqual([['prescription:rejected', expect.objectContaining({ to: [`user:${DOCTOR}`], data: expect.objectContaining({ reason: RX_REJECT_REASON }) })]]);
    expect(JSON.stringify(outboxEvents())).not.toContain(':family');
    expect(notifications()).toEqual([expect.objectContaining({ recipientId: DOCTOR, type: 'prescription_rejected', body: RX_REJECT_REASON, link: 'prescriptions' })]);
  });

  it('only admins decide (doctor 403)', async () => {
    expect((await request(app).post(api(`/prescriptions/${RX}/approve`)).set('Authorization', doctor)).status).toBe(403);
  });
});

describe('PUT /prescriptions/:id (doctor correction)', () => {
  it('own rejected → pending, version + 1, review cleared, new file claimed and the old one released; admins told it was corrected', async () => {
    mockUploads(DOCTOR);
    fakeDb.prescription.findFirst.mockResolvedValueOnce(rxRejected()).mockResolvedValueOnce(rxRejected()).mockResolvedValue(rxRow({ version: 2, upload: { ...rxRow().upload, id: RX_FILE_2 } }));
    const res = await request(app).put(api(`/prescriptions/${RX}`)).set('Authorization', doctor).send(body({ fileId: RX_FILE_2 }));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'pending', version: 2, review: null });
    expect(fakeDb.prescription.updateMany).toHaveBeenCalledWith({
      where: { id: RX, status: 'rejected', version: 1 },
      data: expect.objectContaining({ status: 'pending', version: 2, uploadId: RX_FILE_2, reviewedById: null, reviewedAt: null, rejectionReason: null }),
    });
    expect(fakeDb.upload.updateMany).toHaveBeenCalledWith({ where: { id: RX_FILE, ownerId: DOCTOR }, data: { attachedAt: null } });
    expect(notifications().map((n) => [n.recipientId, n.body])).toEqual([[ADMIN, 'Corrected and resubmitted']]);
    expect(audits()[0]).toMatchObject({ action: 'update', changes: { resubmitted: true, version: 2, fileReplaced: true } });
  });

  it('the same file is kept (not claimed again)', async () => {
    fakeDb.prescription.findFirst.mockResolvedValueOnce(rxRejected()).mockResolvedValueOnce(rxRejected()).mockResolvedValue(rxRow({ version: 2 }));
    const res = await request(app).put(api(`/prescriptions/${RX}`)).set('Authorization', doctor).send(body());
    expect(res.status).toBe(200);
    expect(fakeDb.upload.findFirst).not.toHaveBeenCalled();
    expect(fakeDb.upload.updateMany).not.toHaveBeenCalled();
  });

  it('a pending one → 409 ALREADY_PROCESSED', async () => {
    fakeDb.prescription.findFirst.mockResolvedValue(rxRow());
    const res = await request(app).put(api(`/prescriptions/${RX}`)).set('Authorization', doctor).send(body());
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALREADY_PROCESSED');
  });

  it("another doctor's → 404", async () => {
    fakeDb.prescription.findFirst.mockImplementation(async (args: { where: { doctorId?: string } }) => (args.where.doctorId === OTHER_DOCTOR ? null : rxRejected()));
    const res = await request(app).put(api(`/prescriptions/${RX}`)).set('Authorization', otherDoctor).send(body());
    expect(res.status).toBe(404);
  });

  it("a different patient → 400 patientId 'rx.patient'", async () => {
    fakeDb.prescription.findFirst.mockResolvedValue(rxRejected());
    const res = await request(app).put(api(`/prescriptions/${RX}`)).set('Authorization', doctor).send(body({ patientId: '11111111-1111-4111-8111-222222222222' }));
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ patientId: 'rx.patient' });
  });
});

describe('reads', () => {
  it('admin list: filters, search and newest first; medicationDetails for review; no file link (download is audited)', async () => {
    fakeDb.prescription.findMany.mockResolvedValue([rxRow({ medicationDetails: 'Metformin 500 mg twice daily after food' })]);
    fakeDb.prescription.count.mockResolvedValue(1);
    const res = await request(app).get(api(`/prescriptions?status=pending&search=meera&patientId=${PATIENT}`)).set('Authorization', admin);
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ _id: RX, fileUrl: '', status: 'pending', medicationDetails: 'Metformin 500 mg twice daily after food', doctor: { specialization: 'General physician', registrationNumber: 'KMC-12345' } });
    const args = fakeDb.prescription.findMany.mock.calls[0]![0] as unknown as { where: { AND: unknown[] }; orderBy: unknown[] };
    expect(args.where.AND).toEqual(expect.arrayContaining([{ status: 'pending' }, { patientId: PATIENT }, expect.objectContaining({ OR: expect.any(Array) })]));
    expect(args.orderBy[0]).toEqual({ createdAt: 'desc' });
    expect(storage.signed).toEqual([]);
  });

  it('admin download: signed URL, audit row with action download', async () => {
    fakeDb.prescription.findFirst.mockResolvedValue(rxRow());
    const res = await request(app).get(api(`/prescriptions/${RX}/download`)).set('Authorization', admin);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ signedUrl: expect.stringContaining(RX_FILE), expiresIn: 300, fileName: 'rx-lakshmi.pdf', contentType: 'application/pdf' });
    expect(audits()).toEqual([expect.objectContaining({ action: 'download', resource: 'prescription', resourceId: RX, changes: expect.objectContaining({ fileId: RX_FILE, role: 'admin' }) })]);
  });

  it('mine: own uploads with status filter, newest first', async () => {
    fakeDb.prescription.findMany.mockResolvedValue([rxRejected()]);
    fakeDb.prescription.count.mockResolvedValue(1);
    const res = await request(app).get(api('/prescriptions/mine?status=rejected')).set('Authorization', doctor);
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ status: 'rejected', review: { reason: RX_REJECT_REASON }, version: 1 });
    expect((fakeDb.prescription.findMany.mock.calls[0]![0] as unknown as { where: unknown }).where).toEqual({ doctorId: DOCTOR, status: 'rejected' });
  });
});

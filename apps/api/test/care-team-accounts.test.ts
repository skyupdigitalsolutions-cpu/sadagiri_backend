import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';

const writeAudit = vi.hoisted(() => vi.fn());
const enqueue = vi.hoisted(() => vi.fn(async () => undefined));
const uploadsRepo = vi.hoisted(() => ({ create: vi.fn(), findForServing: vi.fn(), findClaimable: vi.fn(), markAttached: vi.fn() }));
vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});
vi.mock('../src/common/audit', () => ({ writeAudit }));
vi.mock('../src/modules/uploads/uploads.repository', () => ({ uploadsRepository: uploadsRepo }));
vi.mock('../src/jobs/queue', () => ({ enqueue, registerJob: vi.fn(), startWorkers: vi.fn(), stopWorkers: vi.fn() }));

const { fakeDb, resetFakeDb, uniqueViolation } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { verifyPassword } = await import('../src/modules/auth/password');
const { decryptGovId } = await import('../src/common/utils/gov-id');

const { app } = createApp();
const ME = 'adadadad-adad-4ada-8ada-adadadadadad';
const NEW = '11111111-1111-4111-8111-111111111111';
const OLD = '22222222-2222-4222-8222-222222222222';
const PATIENT = '33333333-3333-4333-8333-333333333333';
const ID_DOC = '44444444-4444-4444-8444-444444444444';
const PHOTO = '55555555-5555-4555-8555-555555555555';
const PROOF = '66666666-6666-4666-8666-666666666666';

async function as(role: UserRole) {
  return `Bearer ${await signAccessToken({ userId: ME, role, sessionId: '77777777-7777-4777-8777-777777777777' })}`;
}
const api = (path: string) => `/api/v1${path}`;
const created = () => (fakeDb.user.create.mock.calls[0]![0] as unknown as { data: Record<string, unknown> }).data;
const reused = () => (fakeDb.user.updateMany.mock.calls.find((c) => (c[0] as unknown as { where: { id: string } }).where.id === OLD)![0] as unknown as { data: Record<string, unknown> }).data;

const memberRow = (over: Record<string, unknown> = {}) => ({
  id: NEW,
  name: 'Asha Nair',
  role: 'caretaker',
  mobile: '+919876500031',
  email: null,
  accountStatus: 'active',
  createdAt: new Date('2026-12-24T10:00:00Z'),
  approvedAt: new Date('2026-12-24T10:00:00Z'),
  specialisation: null,
  registrationNumber: null,
  qualification: 'GDA',
  onLeaveUntil: null,
  addressStreet: '14 Temple Road, Malleshwaram, Bengaluru',
  governmentIdType: 'aadhaar',
  governmentIdLast4: '9012',
  rejectionReason: null,
  _count: { assignments: 2 },
  ...over,
});

const staffBody = (over: Record<string, unknown> = {}) => ({
  name: 'Asha Nair',
  designation: 'caretaker',
  mobile: '98765 00031',
  email: '',
  address: '14 Temple Road, Malleshwaram, Bengaluru',
  govIdType: 'aadhaar',
  govIdNumber: '3456 7890 9012',
  qualification: 'GDA',
  autoPassword: true,
  idDocumentFileId: ID_DOC,
  photoFileId: PHOTO,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeDb();
  fakeDb.user.create.mockImplementation(async (args: { data: { name: string } }) => ({ id: NEW, name: args.data.name, createdAt: new Date('2026-12-24T10:00:00Z') }));
  uploadsRepo.findClaimable.mockImplementation(async (_db: unknown, id: string, opts: { contexts: string[] }) => ({ id, storageKey: `${opts.contexts[0]}/k`, mimeType: 'image/png', fileName: 'f.png', context: opts.contexts[0] }));
  uploadsRepo.markAttached.mockImplementation(async (_db: unknown, ids: string[]) => ids.length);
});

/* ───────────── /caretakers ───────────── */
describe('POST /caretakers', () => {
  it('creates an active account, claims the admin’s uploads, audits it and texts a temporary password', async () => {
    fakeDb.user.findFirst.mockResolvedValue(memberRow());
    const res = await request(app).post(api('/caretakers')).set('Authorization', await as('admin')).send(staffBody());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ _id: NEW, name: 'Asha Nair', role: 'caretaker', accountStatus: 'active', assignedPatients: 2, govIdLastFour: '9012' });

    const data = created();
    expect(data).toMatchObject({ role: 'caretaker', designation: 'caretaker', accountStatus: 'active', createdById: ME, approvedById: ME, mobile: '+919876500031', email: null, registrationNumber: null, governmentIdUploadId: ID_DOC, photoUploadId: PHOTO });
    expect(decryptGovId(data.governmentIdEncrypted as string)).toBe('345678909012');
    // Uploaded by the signed-in admin, so the admin owns them until they are attached to the new account.
    expect(uploadsRepo.findClaimable).toHaveBeenCalledWith(fakeDb, ID_DOC, expect.objectContaining({ ownerId: ME, contexts: ['id_document'] }));
    expect(uploadsRepo.findClaimable).toHaveBeenCalledWith(fakeDb, PHOTO, expect.objectContaining({ ownerId: ME, contexts: ['profile_photo'] }));
    expect(uploadsRepo.markAttached).toHaveBeenCalledWith(fakeDb, [ID_DOC, PHOTO], NEW);
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'create', resource: 'user', resourceId: NEW, performedById: ME, changes: { role: 'caretaker', accountStatus: 'active' } });

    const sms = enqueue.mock.calls.find((c) => (c as unknown[])[0] === 'sms.send') as unknown as [string, { to: string; template: string; params: { password: string } }];
    expect(sms[1]).toMatchObject({ to: '+919876500031', template: 'welcome' });
    expect(await verifyPassword(data.passwordHash as string, sms[1].params.password)).toBe(true);
    expect(sms[1].params.password).toMatch(/^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)(?=.*[^A-Za-z0-9]).{12}$/);
  });

  it('a password set by the admin is used as is, and no SMS is sent', async () => {
    fakeDb.user.findFirst.mockResolvedValue(memberRow());
    await request(app).post(api('/caretakers')).set('Authorization', await as('admin')).send(staffBody({ autoPassword: false, password: 'Temple#Road14' }));
    expect(await verifyPassword(created().passwordHash as string, 'Temple#Road14')).toBe(true);
    expect(enqueue.mock.calls.filter((c) => (c as unknown[])[0] === 'sms.send')).toHaveLength(0);
  });

  it('doctors need a valid registration number, stored upper-case', async () => {
    const bad = await request(app).post(api('/caretakers')).set('Authorization', await as('admin')).send(staffBody({ designation: 'doctor', registrationNumber: 'k-1' }));
    expect(bad.status).toBe(400);
    expect(bad.body.error.fieldErrors).toEqual({ registrationNumber: 'staff.registration' });

    fakeDb.user.findFirst.mockResolvedValue(memberRow({ role: 'doctor' }));
    await request(app).post(api('/caretakers')).set('Authorization', await as('admin')).send(staffBody({ designation: 'doctor', registrationNumber: 'kmc77777', specialization: 'Geriatrics' }));
    expect(created()).toMatchObject({ role: 'doctor', registrationNumber: 'KMC77777', specialisation: 'Geriatrics' });
  });

  it('a live account with the mobile → DUPLICATE_MOBILE on the admin form’s field', async () => {
    fakeDb.user.findMany.mockResolvedValue([{ id: OLD, accountStatus: 'active', mobile: '+919876500031', email: null, governmentIdHash: null, registrationNumber: null }]);
    const res = await request(app).post(api('/caretakers')).set('Authorization', await as('admin')).send(staffBody());
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'DUPLICATE_MOBILE', fieldErrors: { mobile: 'mobile.taken' } });
  });

  it('details of a rejected account: its row is reused as an active, admin-created account', async () => {
    fakeDb.user.findMany.mockResolvedValue([{ id: OLD, accountStatus: 'rejected', mobile: '+919876500031', email: null, governmentIdHash: null, registrationNumber: null }]);
    fakeDb.user.findFirst.mockResolvedValue(memberRow({ id: OLD }));
    const res = await request(app).post(api('/caretakers')).set('Authorization', await as('admin')).send(staffBody());
    expect(res.status).toBe(201);
    expect(res.body.data._id).toBe(OLD);
    expect(fakeDb.user.create).not.toHaveBeenCalled();
    expect(reused()).toMatchObject({ accountStatus: 'active', createdById: ME, approvedById: ME, rejectionReason: null, name: 'Asha Nair', governmentIdUploadId: ID_DOC });
    expect(fakeDb.auditLog.deleteMany).not.toHaveBeenCalled();
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ resourceId: OLD, changes: { reusedRejectedAccount: true } });
  });

  it('check-mobile: a rejected account does not hold its number', async () => {
    const res = await request(app).get(api('/caretakers/check-mobile')).query({ number: '9876500031' }).set('Authorization', await as('admin'));
    expect(res.body.data).toEqual({ available: true });
    expect((fakeDb.user.count.mock.calls[0]![0] as unknown as { where: unknown }).where).toEqual({ mobile: '+919876500031', NOT: { accountStatus: 'rejected' } });
  });
});

describe('GET /caretakers, /caretakers/:id, /staff/lookup', () => {
  it('list: staff roles only, filters and paging', async () => {
    fakeDb.user.findMany.mockResolvedValue([memberRow()]);
    fakeDb.user.count.mockResolvedValue(1);
    const res = await request(app).get(api('/caretakers')).query({ status: 'pending_approval', designation: 'all', search: '98765', sort: 'patients:desc' }).set('Authorization', await as('admin'));
    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ page: 1, limit: 20, total: 1, totalPages: 1 });
    const args = fakeDb.user.findMany.mock.calls[0]![0] as unknown as { where: unknown; orderBy: unknown };
    expect(args.where).toEqual({ role: { in: ['caretaker', 'nurse', 'doctor'] }, accountStatus: 'pending_approval', OR: [{ name: { contains: '98765', mode: 'insensitive' } }, { mobile: { contains: '98765' } }] });
    expect(args.orderBy).toEqual([{ assignments: { _count: 'desc' } }, { name: 'asc' }]);
  });

  it('profile with this month’s figures (on time = check-in ≤ 15 min late)', async () => {
    fakeDb.user.findFirst.mockResolvedValue(memberRow());
    fakeDb.patientAssignment.findMany.mockResolvedValue([{ patient: { id: PATIENT, name: 'Lakshmi Devi', patientCode: 'P-1001' } }]);
    fakeDb.visit.findMany
      // completed this month: 09:00 IST = 03:30Z; one on time, one 40 minutes late
      .mockResolvedValueOnce([
        { date: new Date('2026-12-10T00:00:00Z'), startTime: new Date('1970-01-01T09:00:00Z'), checkInAt: new Date('2026-12-10T03:40:00Z') },
        { date: new Date('2026-12-11T00:00:00Z'), startTime: new Date('1970-01-01T09:00:00Z'), checkInAt: new Date('2026-12-11T04:10:00Z') },
      ])
      .mockResolvedValueOnce([]) // recent visits
      .mockResolvedValueOnce([]); // upcoming
    fakeDb.careUpdate.findMany.mockResolvedValue([
      { status: 'approved', submittedAt: new Date('2026-12-10T05:00:00Z'), reviewedAt: new Date('2026-12-10T07:00:00Z') },
      { status: 'approved', submittedAt: new Date('2026-12-11T05:00:00Z'), reviewedAt: new Date('2026-12-11T06:00:00Z') },
      { status: 'rejected', submittedAt: new Date('2026-12-12T05:00:00Z'), reviewedAt: new Date('2026-12-12T08:00:00Z') },
    ]);
    const res = await request(app).get(api(`/caretakers/${NEW}`)).set('Authorization', await as('admin'));
    expect(res.status).toBe(200);
    expect(res.body.data.patients).toEqual([{ _id: PATIENT, name: 'Lakshmi Devi', patientCode: 'P-1001', nextVisitAt: null }]);
    expect(res.body.data.stats).toEqual({ visitsThisMonth: 2, onTimeRate: 50, approvalRate: 67, avgReviewHours: 2 });
  });

  it('staff picker: active accounts of the role', async () => {
    fakeDb.user.findMany.mockResolvedValue([{ id: NEW, name: 'Asha Nair', role: 'nurse' }]);
    const res = await request(app).get(api('/staff/lookup')).query({ role: 'nurse' }).set('Authorization', await as('admin'));
    expect(res.body.data).toEqual([{ _id: NEW, name: 'Asha Nair', role: 'nurse' }]);
    expect((fakeDb.user.findMany.mock.calls[0]![0] as unknown as { where: unknown }).where).toEqual({ role: 'nurse', accountStatus: 'active' });
  });

  it('approve / reject / deactivate are admin commands (403 for staff), reject needs a real reason', async () => {
    expect((await request(app).post(api(`/caretakers/${NEW}/approve`)).set('Authorization', await as('doctor'))).status).toBe(403);
    const res = await request(app).post(api(`/caretakers/${NEW}/reject`)).set('Authorization', await as('admin')).send({ reason: 'no' });
    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors).toEqual({ reason: 'reject.reasonShort' });
  });
});

/* ───────────── /family-members ───────────── */
describe('POST /family-members', () => {
  const body = (over: Record<string, unknown> = {}) => ({ name: 'Ravi Kumar', mobile: '9876500041', relationship: 'son', govIdType: 'pan', govIdNumber: 'abcde9999f', patientId: PATIENT, relationshipProofFileId: PROOF, autoPassword: true, ...over });
  const familyRow = { id: NEW, name: 'Ravi Kumar', mobile: '+919876500041', email: null, accountStatus: 'active', createdAt: new Date('2026-12-24T10:00:00Z'), approvedAt: new Date('2026-12-24T10:00:00Z'), governmentIdType: 'pan', governmentIdLast4: '999F', rejectionReason: null, familyLinks: [{ status: 'active', relationship: 'son', rejectionReason: null, patient: { id: PATIENT, name: 'Lakshmi Devi' }, relationshipProof: { fileName: 'ration-card.pdf' } }] };

  it('creates an active family member linked to the patient at once', async () => {
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT, name: 'Lakshmi Devi', status: 'active', familyLinks: [] });
    fakeDb.user.findFirst.mockResolvedValue(familyRow);
    const res = await request(app).post(api('/family-members')).set('Authorization', await as('admin')).send(body());
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ _id: NEW, name: 'Ravi Kumar', mobile: '+919876500041', relationship: 'son', patient: { _id: PATIENT, name: 'Lakshmi Devi' }, accountStatus: 'active', registeredAt: '2026-12-24T10:00:00.000Z', approvedAt: '2026-12-24T10:00:00.000Z', govIdType: 'pan', govIdLastFour: '999F', proofFileName: 'ration-card.pdf', rejectionReason: null });
    expect(created()).toMatchObject({ role: 'family', accountStatus: 'active', createdById: ME, notificationPreferences: expect.objectContaining({ careUpdates: true }) });
    expect(fakeDb.familyLink.create).toHaveBeenCalledWith({ data: { patientId: PATIENT, familyUserId: NEW, relationship: 'son', relationshipProofUploadId: PROOF, status: 'active', linkedAt: expect.any(Date), approvedById: ME }, select: { id: true } });
    expect(enqueue).toHaveBeenCalledWith('sms.send', expect.objectContaining({ template: 'welcome', to: '+919876500041' }));
  });

  it('FAMILY_LIMIT_REACHED when the patient already has a family member (or a pending request)', async () => {
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT, name: 'Lakshmi Devi', status: 'active', familyLinks: [{ familyUser: { name: 'Priya Sharma' } }] });
    const res = await request(app).post(api('/family-members')).set('Authorization', await as('admin')).send(body());
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FAMILY_LIMIT_REACHED');
    expect(fakeDb.user.create).not.toHaveBeenCalled();
  });

  it('a race for the slot (one-per-patient index) → FAMILY_LIMIT_REACHED', async () => {
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT, name: 'Lakshmi Devi', status: 'active', familyLinks: [] });
    fakeDb.familyLink.create.mockRejectedValueOnce(await uniqueViolation());
    const res = await request(app).post(api('/family-members')).set('Authorization', await as('admin')).send(body());
    expect(res.body.error.code).toBe('FAMILY_LIMIT_REACHED');
  });

  it('unknown or inactive patient → NOT_FOUND on the patient field', async () => {
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT, name: 'Lakshmi Devi', status: 'discharged', familyLinks: [] });
    const res = await request(app).post(api('/family-members')).set('Authorization', await as('admin')).send(body());
    expect(res.status).toBe(404);
    expect(res.body.error.fieldErrors).toEqual({ patientId: 'family.patient' });
  });

  it('the government ID of a rejected applicant is reused, not refused', async () => {
    fakeDb.patient.findUnique.mockResolvedValue({ id: PATIENT, name: 'Lakshmi Devi', status: 'active', familyLinks: [] });
    fakeDb.user.findMany.mockResolvedValue([{ id: OLD, accountStatus: 'rejected', mobile: '+919811111111', email: null, governmentIdHash: 'x', registrationNumber: null }]);
    fakeDb.user.findFirst.mockResolvedValue({ ...familyRow, id: OLD });
    const res = await request(app).post(api('/family-members')).set('Authorization', await as('admin')).send(body());
    expect(res.status).toBe(201);
    expect(reused()).toMatchObject({ mobile: '+919876500041', role: 'family', accountStatus: 'active' });
  });

  it('list: family accounts with their current request or link', async () => {
    fakeDb.user.findMany.mockResolvedValue([familyRow]);
    fakeDb.user.count.mockResolvedValue(1);
    const res = await request(app).get(api('/family-members')).query({ relationship: 'son', status: 'all' }).set('Authorization', await as('admin'));
    expect(res.body.data).toHaveLength(1);
    expect((fakeDb.user.findMany.mock.calls[0]![0] as unknown as { where: unknown }).where).toEqual({ role: 'family', familyLinks: { some: { status: { in: ['pending', 'active', 'rejected'] }, relationship: 'son' } } });
  });
});

/* ───────────── /admin-users ───────────── */
describe('/admin-users', () => {
  it('super_admin only (admins get 403)', async () => {
    expect((await request(app).get(api('/admin-users')).set('Authorization', await as('admin'))).status).toBe(403);
    expect((await request(app).post(api('/admin-users')).set('Authorization', await as('admin')).send({})).status).toBe(403);
  });

  it('invites an active admin with a temporary password by SMS', async () => {
    fakeDb.user.findUnique.mockResolvedValue({ id: NEW, name: 'Meera Iyer', role: 'admin', mobile: '+919876500051', email: 'meera@sadagiri.test', accountStatus: 'active', lastActiveAt: null, lastLoginAt: null });
    const res = await request(app).post(api('/admin-users')).set('Authorization', await as('super_admin')).send({ fullName: 'Meera Iyer', mobile: '9876500051', email: 'Meera@Sadagiri.test', role: 'admin' });
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ _id: NEW, fullName: 'Meera Iyer', role: 'admin', mobile: '+919876500051', email: 'meera@sadagiri.test', accountStatus: 'active', lastActiveAt: null });
    expect(created()).toMatchObject({ role: 'admin', email: 'meera@sadagiri.test', accountStatus: 'active', notificationPreferences: expect.objectContaining({ criticalAlerts: true }) });
    expect(enqueue).toHaveBeenCalledWith('sms.send', expect.objectContaining({ template: 'welcome', to: '+919876500051' }));
  });

  it('a taken email → DUPLICATE_EMAIL', async () => {
    fakeDb.user.findMany.mockResolvedValue([{ id: OLD, accountStatus: 'active', mobile: '+919000000001', email: 'meera@sadagiri.test', governmentIdHash: null, registrationNumber: null }]);
    const res = await request(app).post(api('/admin-users')).set('Authorization', await as('super_admin')).send({ fullName: 'Meera Iyer', mobile: '9876500051', email: 'meera@sadagiri.test', role: 'admin' });
    expect(res.body.error).toMatchObject({ code: 'DUPLICATE_EMAIL', fieldErrors: { email: 'register.emailTaken' } });
  });
});

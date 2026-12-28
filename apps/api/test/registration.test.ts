import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestMeta } from '../src/common/context';
import { AppError } from '../src/common/errors';

/* ---------- Mocks: no database ---------- */
const repo = vi.hoisted(() => ({
  mobileTaken: vi.fn(),
  emailTaken: vi.fn(),
  registrationNumberTaken: vi.fn(),
  findPatientForRequest: vi.fn(),
  createFamilyLink: vi.fn(),
  findSelfRegistration: vi.fn(),
}));
const uploadsRepo = vi.hoisted(() => ({ create: vi.fn(), findForServing: vi.fn(), findClaimable: vi.fn(), markAttached: vi.fn() }));
const writeAudit = vi.hoisted(() => vi.fn());

vi.mock('../src/modules/registration/registration.repository', () => ({ registrationRepository: repo }));
vi.mock('../src/modules/uploads/uploads.repository', () => ({ uploadsRepository: uploadsRepo }));
vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});
vi.mock('../src/common/audit', () => ({ writeAudit }));

const { fakeDb, resetFakeDb, uniqueViolation } = await import('./helpers/fake-db');

const { registrationService } = await import('../src/modules/registration/registration.service');
const { familyRegisterBody, staffRegisterBody, checkRegistrationQuery } = await import('../src/modules/registration/registration.schemas');
const { parse } = await import('../src/common/validation');
const { decryptGovId, govIdHash } = await import('../src/common/utils/gov-id');
const { verifyPassword } = await import('../src/modules/auth/password');

/* ---------- Fixtures ---------- */
const PATIENT_ID = '66666666-6666-4666-8666-666666666666';
const ID_DOC = '77777777-7777-4777-8777-777777777777';
const PROOF = '88888888-8888-4888-8888-888888888888';
const NEW_USER = '99999999-9999-4999-8999-999999999999';
const OLD_USER = '12121212-1212-4121-8121-121212121212';
const OTHER_USER = '34343434-3434-4343-8343-343434343434';
let ipCounter = 0;
const meta = (): RequestMeta => ({ requestId: 'req-reg', ip: `10.1.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`, userAgent: 'vitest', platform: 'web', language: 'kn' });

const familyInput = (over: Record<string, unknown> = {}) =>
  parse(familyRegisterBody, {
    fullName: 'Priya Sharma',
    mobile: '98765 43210',
    email: 'Priya@Example.com',
    relationship: 'daughter',
    governmentIdType: 'aadhaar',
    governmentIdNumber: '2345 6789 0123',
    idDocumentFileId: ID_DOC,
    relationshipProofFileId: PROOF,
    patientId: PATIENT_ID,
    password: 'Sunrise#2026',
    confirmPassword: 'Sunrise#2026',
    ...over,
  });

const staffInput = (over: Record<string, unknown> = {}) =>
  parse(staffRegisterBody, {
    role: 'doctor',
    fullName: 'Dr Kavya Rao',
    mobile: '9876500021',
    address: '12 MG Road, Indiranagar, Bengaluru',
    govIdType: 'pan',
    govIdNumber: 'abcde1234f',
    govIdFileId: ID_DOC,
    photoFileId: null,
    password: 'Kavya#Clinic9',
    doctor: { registrationNumber: 'kmc55555', specialization: 'Geriatrics', clinic: 'Rao Clinic' },
    ...over,
  });

async function rejection(p: Promise<unknown>): Promise<AppError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  return err as AppError;
}

/** An existing account holding some of the identifiers. */
const holder = (over: Record<string, unknown>) => ({ id: OLD_USER, accountStatus: 'rejected', mobile: '+919999999999', email: null, governmentIdHash: null, registrationNumber: null, ...over });
const createdData = (i = 0) => (fakeDb.user.create.mock.calls[i]![0] as unknown as { data: Record<string, string> }).data;

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeDb();
  repo.mobileTaken.mockResolvedValue(false);
  repo.emailTaken.mockResolvedValue(false);
  repo.registrationNumberTaken.mockResolvedValue(false);
  repo.findPatientForRequest.mockResolvedValue({ id: PATIENT_ID, name: 'Lakshmi Devi', status: 'active', _count: { familyLinks: 0 } });
  fakeDb.user.create.mockImplementation(async (args: { data: { name: string } }) => ({ id: NEW_USER, name: args.data.name, createdAt: new Date('2026-12-23T10:00:00Z') }));
  repo.createFamilyLink.mockResolvedValue({ id: 'link-1' });
  uploadsRepo.findClaimable.mockImplementation(async (_db: unknown, id: string, opts: { contexts: string[] }) => ({
    id,
    storageKey: `${opts.contexts[0]}/k`,
    mimeType: 'image/png',
    fileName: 'f.png',
    context: opts.contexts[0],
  }));
  uploadsRepo.markAttached.mockImplementation(async (_db: unknown, ids: string[]) => ids.length);
});

/* ───────────── Request validation ───────────── */
describe('registration bodies', () => {
  it('normalises the mobile and email', () => {
    const v = familyInput();
    expect(v.mobile).toBe('+919876543210');
    expect(v.email).toBe('priya@example.com');
  });

  it('reports field errors as validation keys', () => {
    const err = (() => {
      try {
        familyInput({ confirmPassword: 'Other#2026', relationship: 'friend', password: 'password1' });
      } catch (e) {
        return e as AppError;
      }
      throw new Error('expected a validation error');
    })();
    expect(err.fieldErrors).toEqual({ relationship: 'register.relationship', password: 'password.weak' });
  });

  it('checks the ID number against its type (cross-field, once the fields themselves are valid)', () => {
    for (const [type, number, key] of [
      ['aadhaar', '1234', 'govId.aadhaar'],
      ['pan', 'ABCD1234', 'govId.pan'],
      ['driving_licence', 'KA0', 'govId.dl'],
    ] as const) {
      try {
        familyInput({ governmentIdType: type, governmentIdNumber: number });
        throw new Error('expected a validation error');
      } catch (e) {
        expect((e as AppError).fieldErrors).toEqual({ governmentIdNumber: key });
      }
    }
  });

  it('refuses common passwords and mismatched confirmation', () => {
    expect(() => familyInput({ password: 'Welcome@123', confirmPassword: 'Welcome@123' })).toThrow(AppError);
    try {
      familyInput({ confirmPassword: 'Sunrise#2027' });
    } catch (e) {
      expect((e as AppError).fieldErrors).toEqual({ confirmPassword: 'password.mismatch' });
    }
  });

  it('checks the designation-specific staff fields with flat field names', () => {
    try {
      staffInput({ doctor: { registrationNumber: 'x', specialization: '' } });
      throw new Error('expected a validation error');
    } catch (e) {
      expect((e as AppError).fieldErrors).toMatchObject({ registrationNumber: 'staffReg.registration', specialization: 'staffReg.specialization' });
    }
    try {
      staffInput({ role: 'nurse', doctor: undefined });
      throw new Error('expected a validation error');
    } catch (e) {
      expect((e as AppError).fieldErrors).toMatchObject({ qualification: 'staffReg.qualification' });
    }
    expect(staffInput({ role: 'caretaker', doctor: undefined }).role).toBe('caretaker');
  });

  it('upper-cases doctor registration numbers in the availability check', () => {
    expect(parse(checkRegistrationQuery, { number: 'kmc55555' })).toEqual({ number: 'KMC55555' });
    expect(() => parse(checkRegistrationQuery, { number: 'k-1' })).toThrow(AppError);
  });
});

/* ───────────── POST /auth/register (family) ───────────── */
describe('family registration', () => {
  it('creates a pending account and a pending link, claims both documents, and audits it', async () => {
    const res = await registrationService.registerFamily(familyInput(), meta());
    expect(res).toEqual({ _id: NEW_USER, fullName: 'Priya Sharma', accountStatus: 'pending_approval', message: expect.any(String) });

    const data = createdData();
    expect(data).toMatchObject({
      name: 'Priya Sharma',
      mobile: '+919876543210',
      email: 'priya@example.com',
      role: 'family',
      accountStatus: 'pending_approval',
      governmentIdType: 'aadhaar',
      governmentIdLast4: '0123',
      governmentIdHash: govIdHash('aadhaar', '234567890123'),
      governmentIdUploadId: ID_DOC,
      language: 'kn',
    });
    // Encrypted, not stored in the clear; the password is an Argon2id hash.
    expect(data.governmentIdEncrypted).not.toContain('234567890123');
    expect(decryptGovId(data.governmentIdEncrypted as string)).toBe('234567890123');
    expect(data.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(data.passwordHash as string, 'Sunrise#2026')).toBe(true);

    expect(repo.createFamilyLink).toHaveBeenCalledWith(fakeDb, { patientId: PATIENT_ID, familyUserId: NEW_USER, relationship: 'daughter', relationshipProofUploadId: PROOF });
    // Only anonymous, unattached uploads of the right kind can be claimed.
    expect(uploadsRepo.findClaimable).toHaveBeenCalledWith(fakeDb, ID_DOC, expect.objectContaining({ ownerId: null, contexts: ['id_document'] }));
    expect(uploadsRepo.findClaimable).toHaveBeenCalledWith(fakeDb, PROOF, expect.objectContaining({ ownerId: null, contexts: ['relationship_proof'] }));
    expect(uploadsRepo.markAttached).toHaveBeenCalledWith(fakeDb, [ID_DOC, PROOF], NEW_USER);
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'create', resource: 'user', resourceId: NEW_USER, performedById: NEW_USER });
  });

  it('404 NOT_FOUND for an unknown or inactive patient', async () => {
    repo.findPatientForRequest.mockResolvedValue(null);
    const err = await rejection(registrationService.registerFamily(familyInput(), meta()));
    expect(err.code).toBe('NOT_FOUND');
    expect(err.fieldErrors).toEqual({ patientId: 'register.patient' });
    repo.findPatientForRequest.mockResolvedValue({ id: PATIENT_ID, name: 'X', status: 'discharged', _count: { familyLinks: 0 } });
    expect((await rejection(registrationService.registerFamily(familyInput(), meta()))).code).toBe('NOT_FOUND');
    expect((await rejection(registrationService.registerFamily(familyInput({ patientId: 'not-a-uuid' }), meta()))).code).toBe('NOT_FOUND');
  });

  it('PATIENT_LINKED when the patient already has a family member or a pending request', async () => {
    repo.findPatientForRequest.mockResolvedValue({ id: PATIENT_ID, name: 'X', status: 'active', _count: { familyLinks: 1 } });
    const err = await rejection(registrationService.registerFamily(familyInput(), meta()));
    expect(err.code).toBe('PATIENT_LINKED');
    expect(err.status).toBe(409);
    expect(err.fieldErrors).toEqual({ patientId: 'register.patientLinked' });
    expect(fakeDb.user.create).not.toHaveBeenCalled();
  });

  it.each([
    ['mobile', { mobile: '+919876543210' }, 'DUPLICATE_MOBILE', { mobile: 'register.mobileTaken' }],
    ['email', { email: 'priya@example.com' }, 'DUPLICATE_EMAIL', { email: 'register.emailTaken' }],
    ['government ID', { governmentIdHash: govIdHash('aadhaar', '234567890123') }, 'DUPLICATE_ID', { governmentIdNumber: 'register.idTaken' }],
  ] as const)('a live account with the same %s → %s', async (_what, held, code, fieldErrors) => {
    fakeDb.user.findMany.mockResolvedValue([holder({ ...held, accountStatus: 'pending_approval' })]);
    const err = await rejection(registrationService.registerFamily(familyInput(), meta()));
    expect(err.code).toBe(code);
    expect(err.status).toBe(409);
    expect(err.fieldErrors).toEqual(fieldErrors);
  });

  it('refuses a document that is missing, already used or not anonymous', async () => {
    uploadsRepo.findClaimable.mockResolvedValueOnce(null);
    const err = await rejection(registrationService.registerFamily(familyInput(), meta()));
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.fieldErrors).toEqual({ idDocumentFileId: 'register.idDocRequired' });
  });

  it('explains a lost race on a unique index with the specific error', async () => {
    fakeDb.user.create.mockRejectedValueOnce(await uniqueViolation());
    // Free at the pre-check, taken by the time of the insert.
    fakeDb.user.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([holder({ mobile: '+919876543210', accountStatus: 'active' })]);
    expect((await rejection(registrationService.registerFamily(familyInput(), meta()))).code).toBe('DUPLICATE_MOBILE');
  });

  it('a race for the one family slot of the patient → PATIENT_LINKED', async () => {
    repo.createFamilyLink.mockRejectedValueOnce(await uniqueViolation());
    expect((await rejection(registrationService.registerFamily(familyInput(), meta()))).code).toBe('PATIENT_LINKED');
  });
});

/* ───────────── POST /auth/register/staff ───────────── */
describe('staff registration', () => {
  it('creates a pending doctor with an upper-cased registration number', async () => {
    const res = await registrationService.registerStaff(staffInput(), meta());
    expect(res).toEqual({ registrationId: NEW_USER, status: 'pending_approval', submittedAt: '2026-12-23T10:00:00.000Z' });
    expect(createdData()).toMatchObject({
      role: 'doctor',
      designation: 'doctor',
      accountStatus: 'pending_approval',
      mobile: '+919876500021',
      addressStreet: '12 MG Road, Indiranagar, Bengaluru',
      registrationNumber: 'KMC55555',
      specialisation: 'Geriatrics',
      clinic: 'Rao Clinic',
      governmentIdType: 'pan',
      governmentIdLast4: '234F',
      photoUploadId: null,
    });
    expect(uploadsRepo.markAttached).toHaveBeenCalledWith(fakeDb, [ID_DOC], NEW_USER);
  });

  it('maps nurse and caretaker profile fields', async () => {
    await registrationService.registerStaff(staffInput({ role: 'nurse', doctor: undefined, nurse: { qualification: 'GNM', specialization: 'ICU' } }), meta());
    expect(createdData(0)).toMatchObject({ role: 'nurse', qualification: 'GNM', specialisation: 'ICU' });
    await registrationService.registerStaff(staffInput({ role: 'caretaker', doctor: undefined, caretaker: { experience: '3 years' } }), meta());
    expect(createdData(1)).toMatchObject({ role: 'caretaker', qualification: null, experience: '3 years' });
  });

  it('DUPLICATE_REGISTRATION for a taken doctor registration number', async () => {
    fakeDb.user.findMany.mockResolvedValue([holder({ registrationNumber: 'KMC55555', accountStatus: 'active' })]);
    const err = await rejection(registrationService.registerStaff(staffInput(), meta()));
    expect(err.code).toBe('DUPLICATE_REGISTRATION');
    expect(err.fieldErrors).toEqual({ registrationNumber: 'DUPLICATE_REGISTRATION' });
  });

  it('DUPLICATE_ID uses the staff form field name', async () => {
    fakeDb.user.findMany.mockResolvedValue([holder({ governmentIdHash: govIdHash('pan', 'ABCDE1234F'), accountStatus: 'deactivated' })]);
    const err = await rejection(registrationService.registerStaff(staffInput(), meta()));
    expect(err.fieldErrors).toEqual({ govIdNumber: 'register.idTaken' });
  });

  it('claims an optional photo upload too', async () => {
    const photo = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await registrationService.registerStaff(staffInput({ photoFileId: photo }), meta());
    expect(uploadsRepo.findClaimable).toHaveBeenCalledWith(fakeDb, photo, expect.objectContaining({ contexts: ['profile_photo'] }));
    expect(createdData().photoUploadId).toBe(photo);
  });
});

/* ───────────── Rejected accounts do not block their identifiers ───────────── */
describe('re-registering with the details of a rejected account', () => {
  const reuseCall = () => fakeDb.user.updateMany.mock.calls.map((c) => c[0] as unknown as { where: { id: string; accountStatus: string }; data: Record<string, unknown> }).find((c) => c.where.id === OLD_USER)!;

  it('takes over the rejected row as a new pending family request (details replaced, history kept)', async () => {
    fakeDb.user.findMany.mockResolvedValue([holder({ mobile: '+919876543210', email: 'priya@example.com' })]);
    const res = await registrationService.registerFamily(familyInput(), meta());

    expect(res._id).toBe(OLD_USER);
    expect(fakeDb.user.create).not.toHaveBeenCalled();
    const { where, data } = reuseCall();
    // Only while it is still rejected (a concurrent reuse loses).
    expect(where).toEqual({ id: OLD_USER, accountStatus: 'rejected' });
    expect(data).toMatchObject({
      name: 'Priya Sharma',
      role: 'family',
      accountStatus: 'pending_approval',
      governmentIdUploadId: ID_DOC,
      governmentIdLast4: '0123',
      rejectionReason: null,
      approvedAt: null,
      approvedById: null,
      createdById: null,
      loginAttempts: 0,
      registrationNumber: null,
      version: { increment: 1 },
    });
    expect(await verifyPassword(data.passwordHash as string, 'Sunrise#2026')).toBe(true);
    // Leftovers of the earlier application go; audit rows are never touched.
    expect(fakeDb.notification.deleteMany).toHaveBeenCalledWith({ where: { recipientId: OLD_USER } });
    expect(fakeDb.deviceToken.deleteMany).toHaveBeenCalledWith({ where: { userId: OLD_USER } });
    expect(fakeDb.auditLog.deleteMany).not.toHaveBeenCalled();
    expect(repo.createFamilyLink).toHaveBeenCalledWith(fakeDb, expect.objectContaining({ familyUserId: OLD_USER }));
    expect(uploadsRepo.markAttached).toHaveBeenCalledWith(fakeDb, [ID_DOC, PROOF], OLD_USER);
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'create', resourceId: OLD_USER, changes: { selfRegistration: true, reusedRejectedAccount: true } });
  });

  it('a rejected caretaker can apply again as a doctor (role and profile replaced)', async () => {
    fakeDb.user.findMany.mockResolvedValue([holder({ mobile: '+919876500021', registrationNumber: null })]);
    const res = await registrationService.registerStaff(staffInput(), meta());
    expect(res.registrationId).toBe(OLD_USER);
    expect(reuseCall().data).toMatchObject({ role: 'doctor', designation: 'doctor', accountStatus: 'pending_approval', registrationNumber: 'KMC55555', experience: null });
  });

  it('frees the identifiers another rejected account still holds', async () => {
    const hash = govIdHash('aadhaar', '234567890123');
    fakeDb.user.findMany.mockResolvedValue([holder({ id: OTHER_USER, mobile: '+919811111111', governmentIdHash: hash }), holder({ mobile: '+919876543210' })]);
    await registrationService.registerFamily(familyInput(), meta());
    // The row with the same mobile is reused …
    expect(reuseCall().data).toMatchObject({ mobile: '+919876543210' });
    // … and the other rejected row gives up the ID number.
    expect(fakeDb.user.updateMany).toHaveBeenCalledWith({
      where: { id: OTHER_USER, accountStatus: 'rejected' },
      data: { governmentIdHash: null, governmentIdEncrypted: null, governmentIdLast4: null, governmentIdType: null },
    });
  });

  it('a live account still blocks, even when a rejected one matches too', async () => {
    fakeDb.user.findMany.mockResolvedValue([holder({ mobile: '+919876543210' }), holder({ id: OTHER_USER, email: 'priya@example.com', accountStatus: 'active' })]);
    expect((await rejection(registrationService.registerFamily(familyInput(), meta()))).code).toBe('DUPLICATE_EMAIL');
    expect(fakeDb.user.updateMany).not.toHaveBeenCalled();
  });

  it('CONFLICT when the rejected row changed in the meantime', async () => {
    fakeDb.user.findMany.mockResolvedValue([holder({ mobile: '+919876543210' })]);
    fakeDb.user.updateMany.mockResolvedValue({ count: 0 });
    expect((await rejection(registrationService.registerFamily(familyInput(), meta()))).code).toBe('CONFLICT');
  });
});

/* ───────────── Availability and status ───────────── */
describe('availability checks and registration status', () => {
  it('check-mobile / check-email / check-registration answer { available }', async () => {
    repo.mobileTaken.mockResolvedValue(true);
    expect(await registrationService.checkMobile('+919000000001', meta())).toEqual({ available: false });
    expect(await registrationService.checkEmail('a@b.co', meta())).toEqual({ available: true });
    repo.registrationNumberTaken.mockResolvedValue(true);
    expect(await registrationService.checkRegistrationNumber('KMC55555', meta())).toEqual({ available: false });
  });

  it('rate-limits lookups per IP', async () => {
    const fixed: RequestMeta = { ...meta(), ip: '10.250.0.1' };
    for (let i = 0; i < 30; i++) await registrationService.checkMobile('+919000000001', fixed);
    expect((await rejection(registrationService.checkMobile('+919000000001', fixed))).status).toBe(429);
  });

  const base = { name: 'Priya Sharma', createdAt: new Date('2026-12-20T10:00:00Z'), updatedAt: new Date('2026-12-21T10:00:00Z'), approvedAt: null, rejectionReason: null };

  it('pending family request, with the patient name', async () => {
    repo.findSelfRegistration.mockResolvedValue({ ...base, role: 'family', accountStatus: 'pending_approval', familyLinks: [{ status: 'pending', linkedAt: null, rejectionReason: null, patient: { name: 'Lakshmi Devi' } }] });
    expect(await registrationService.status('+919876543210', meta())).toEqual({
      status: 'pending_approval',
      role: 'family',
      fullName: 'Priya Sharma',
      patientName: 'Lakshmi Devi',
      submittedAt: '2026-12-20T10:00:00.000Z',
      reviewedAt: null,
      reason: null,
    });
  });

  it('approved staff registration (no patientName)', async () => {
    repo.findSelfRegistration.mockResolvedValue({ ...base, role: 'nurse', accountStatus: 'active', approvedAt: new Date('2026-12-22T09:00:00Z'), familyLinks: [] });
    const res = await registrationService.status('+919876500021', meta());
    expect(res).toMatchObject({ status: 'approved', role: 'nurse', reviewedAt: '2026-12-22T09:00:00.000Z' });
    expect(res).not.toHaveProperty('patientName');
  });

  it('rejected, with the reason', async () => {
    repo.findSelfRegistration.mockResolvedValue({ ...base, role: 'family', accountStatus: 'rejected', rejectionReason: 'Document unreadable', familyLinks: [] });
    expect(await registrationService.status('+919876543210', meta())).toMatchObject({ status: 'rejected', reason: 'Document unreadable' });
  });

  it('404 when there is no self-registration for the number', async () => {
    repo.findSelfRegistration.mockResolvedValue(null);
    expect((await rejection(registrationService.status('+919876543210', meta()))).code).toBe('NOT_FOUND');
  });
});

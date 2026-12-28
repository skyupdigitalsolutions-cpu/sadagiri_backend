import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext, RequestMeta } from '../src/common/context';
import { AppError } from '../src/common/errors';

/* ---------- Mocks: no database ---------- */
const repo = vi.hoisted(() => ({
  findFamilyProfile: vi.fn(),
  findStaffProfile: vi.fn(),
  staffStats: vi.fn(),
  findPreferences: vi.fn(),
  savePreferences: vi.fn(),
  findNameAndEmail: vi.fn(),
  emailUsedByOther: vi.fn(),
  updateNameAndEmail: vi.fn(),
  mobileUsedByOther: vi.fn(),
  supersedePending: vi.fn(),
  createChangeRequest: vi.fn(),
  upsertDevice: vi.fn(),
  deleteDevice: vi.fn(),
}));
const uploadsRepo = vi.hoisted(() => ({ create: vi.fn(), findForServing: vi.fn(), findClaimable: vi.fn(), markAttached: vi.fn() }));
const fakeDb = vi.hoisted(() => ({ $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({ tx: true })) }));
const writeAudit = vi.hoisted(() => vi.fn());

vi.mock('../src/modules/users/users.repository', () => ({ usersRepository: repo, pendingChangeSelect: {} }));
vi.mock('../src/modules/uploads/uploads.repository', () => ({ uploadsRepository: uploadsRepo }));
vi.mock('../src/config/database', () => ({ getDb: () => fakeDb }));
vi.mock('../src/common/audit', () => ({ writeAudit }));

const { usersService } = await import('../src/modules/users/users.service');
const { changeRequestBody, deviceBody, updateMeBody } = await import('../src/modules/users/users.schemas');
const { parse } = await import('../src/common/validation');

const ME = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const as = (role: AuthContext['role']): AuthContext => ({ userId: ME, role, sessionId: 's-1' });
const meta: RequestMeta = { requestId: 'req-u', ip: '10.0.0.1', userAgent: 'vitest', platform: 'web', language: 'en' };

async function rejection(p: Promise<unknown>): Promise<AppError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  return err as AppError;
}

beforeEach(() => {
  vi.clearAllMocks();
  repo.staffStats.mockResolvedValue({ visitsThisMonth: 4, updatesApproved: 9, patients: 2 });
  repo.mobileUsedByOther.mockResolvedValue(0);
  repo.emailUsedByOther.mockResolvedValue(0);
  repo.createChangeRequest.mockImplementation(async (_tx: unknown, d: { field: string; value: string; uploadId: string | null }) => ({
    id: 'chg-1',
    ...d,
    status: 'pending',
    requestedAt: new Date('2026-12-23T08:00:00Z'),
  }));
  uploadsRepo.markAttached.mockImplementation(async (_db: unknown, ids: string[]) => ids.length);
});

/* ───────────── GET /users/me ───────────── */
describe('GET /users/me', () => {
  it('family → FamilyProfile with the linked patient', async () => {
    repo.findFamilyProfile.mockResolvedValue({
      id: ME,
      name: 'Priya Sharma',
      mobile: '+919876543210',
      email: null,
      accountStatus: 'active',
      approvedAt: new Date('2026-12-22T00:00:00Z'),
      createdAt: new Date('2026-12-20T00:00:00Z'),
      familyLinks: [{ relationship: 'daughter', linkedAt: new Date(), patient: { id: 'p-1', name: 'Lakshmi Devi' } }],
    });
    expect(await usersService.familyProfile(as('family'))).toEqual({
      _id: ME,
      fullName: 'Priya Sharma',
      mobile: '+919876543210',
      relationship: 'daughter',
      linkedPatient: { _id: 'p-1', name: 'Lakshmi Devi' },
      accountStatus: 'active',
      memberSince: '2026-12-22T00:00:00.000Z',
    });
  });

  it('family without an active link → ACCESS_REVOKED', async () => {
    repo.findFamilyProfile.mockResolvedValue({ id: ME, name: 'P', mobile: '+919876543210', email: null, accountStatus: 'active', approvedAt: null, createdAt: new Date(), familyLinks: [] });
    expect((await rejection(usersService.familyProfile(as('family')))).code).toBe('ACCESS_REVOKED');
  });

  it('staff → StaffProfile: masked ID, stats, pending change, doctor-only fields', async () => {
    repo.findStaffProfile.mockResolvedValue({
      id: ME,
      name: 'Dr Kavya Rao',
      role: 'doctor',
      mobile: '+919876500021',
      addressStreet: '12 MG Road, Bengaluru',
      approvedAt: null,
      governmentIdType: 'pan',
      governmentIdLast4: '234F',
      qualification: null,
      experience: null,
      specialisation: 'Geriatrics',
      registrationNumber: 'KMC55555',
      clinic: null,
      trustedPrescriber: true,
      photoUpload: null,
      profileChanges: [{ id: 'chg-0', field: 'address', value: 'New address, Mysuru', uploadId: null, status: 'pending', requestedAt: new Date('2026-12-23T07:00:00Z') }],
    });
    const p = await usersService.staffProfile(as('doctor'));
    expect(p).toEqual({
      _id: ME,
      fullName: 'Dr Kavya Rao',
      role: 'doctor',
      mobile: '+919876500021',
      address: '12 MG Road, Bengaluru',
      photoUrl: null,
      approvedAt: null,
      govId: { type: 'pan', last4: '234F' },
      specialization: 'Geriatrics',
      registrationNumber: 'KMC55555',
      trustedPublisher: true,
      stats: { visitsThisMonth: 4, updatesApproved: 9, patients: 2 },
      pendingChange: { _id: 'chg-0', field: 'address', value: 'New address, Mysuru', fileId: null, status: 'pending', requestedAt: '2026-12-23T07:00:00.000Z' },
    });
    // The government ID number itself is never part of the profile.
    expect(JSON.stringify(p)).not.toMatch(/governmentId|Encrypted/);
  });

  it('signs the profile photo URL', async () => {
    repo.findStaffProfile.mockResolvedValue({
      id: ME, name: 'Asha', role: 'caretaker', mobile: '+919876500022', addressStreet: null, approvedAt: null, governmentIdType: 'aadhaar', governmentIdLast4: '0123',
      qualification: null, experience: '2 years', specialisation: null, registrationNumber: null, clinic: null, trustedPrescriber: false,
      photoUpload: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', storageKey: 'profile_photo/k.png', mimeType: 'image/png', fileName: 'me.png' },
      profileChanges: [],
    });
    const p = await usersService.staffProfile(as('caretaker'));
    expect(p.photoUrl).toMatch(/^http:\/\/localhost:3000\/api\/files\//);
    expect(p).not.toHaveProperty('trustedPublisher');
    expect(p.experience).toBe('2 years');
  });
});

/* ───────────── PUT /users/me (admin) ───────────── */
describe('PUT /users/me', () => {
  it('updates name and email and audits before/after', async () => {
    repo.findNameAndEmail.mockResolvedValue({ name: 'Super Admin', email: null });
    repo.updateNameAndEmail.mockResolvedValue({ name: 'Asha Admin', email: 'asha@example.com' });
    const body = parse(updateMeBody, { fullName: ' Asha Admin ', email: 'Asha@Example.com' });
    expect(await usersService.updateMe(as('admin'), body, meta)).toEqual({ fullName: 'Asha Admin', email: 'asha@example.com' });
    expect(repo.updateNameAndEmail).toHaveBeenCalledWith({ tx: true }, ME, { name: 'Asha Admin', email: 'asha@example.com' });
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'update', resource: 'user', changes: { before: { email: null }, after: { email: 'asha@example.com' } } });
  });

  it('DUPLICATE_EMAIL when another account has the email', async () => {
    repo.emailUsedByOther.mockResolvedValue(1);
    const err = await rejection(usersService.updateMe(as('admin'), parse(updateMeBody, { fullName: 'Asha', email: 'taken@example.com' }), meta));
    expect(err.code).toBe('DUPLICATE_EMAIL');
    expect(err.fieldErrors).toEqual({ email: 'register.emailTaken' });
  });
});

/* ───────────── POST /users/me/change-requests ───────────── */
describe('profile change requests', () => {
  it('validates the value per field', async () => {
    const err = await rejection(usersService.requestChange(as('caretaker'), parse(changeRequestBody, { field: 'address', value: 'short' })));
    expect(err.fieldErrors).toEqual({ value: 'patient.address' });
    const mob = await rejection(usersService.requestChange(as('caretaker'), parse(changeRequestBody, { field: 'mobile', value: '12345' })));
    expect(mob.fieldErrors).toEqual({ value: 'mobile.invalid' });
  });

  it('normalises a new mobile and refuses one in use', async () => {
    const ok = await usersService.requestChange(as('nurse'), parse(changeRequestBody, { field: 'mobile', value: '98765 11111' }));
    expect(ok).toMatchObject({ field: 'mobile', value: '+919876511111', status: 'pending' });
    repo.mobileUsedByOther.mockResolvedValue(1);
    const err = await rejection(usersService.requestChange(as('nurse'), parse(changeRequestBody, { field: 'mobile', value: '9876511111' })));
    expect(err.code).toBe('DUPLICATE_MOBILE');
    expect(err.fieldErrors).toEqual({ value: 'mobile.taken' });
  });

  it('a photo change needs an own, unused profile_photo upload, and supersedes the open request', async () => {
    const noFile = await rejection(usersService.requestChange(as('caretaker'), parse(changeRequestBody, { field: 'photo', value: '' })));
    expect(noFile.fieldErrors).toEqual({ fileId: 'profileChange.photo' });

    const fileId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    uploadsRepo.findClaimable.mockResolvedValue({ id: fileId, storageKey: 'k', mimeType: 'image/jpeg', fileName: 'new.jpg', context: 'profile_photo' });
    const res = await usersService.requestChange(as('caretaker'), parse(changeRequestBody, { field: 'photo', value: '', fileId }));
    expect(res).toEqual({ _id: 'chg-1', field: 'photo', value: 'new.jpg', fileId, status: 'pending', requestedAt: '2026-12-23T08:00:00.000Z' });
    expect(uploadsRepo.findClaimable).toHaveBeenCalledWith({ tx: true }, fileId, expect.objectContaining({ ownerId: ME, contexts: ['profile_photo'] }));
    expect(repo.supersedePending).toHaveBeenCalledWith({ tx: true }, ME);
    expect(uploadsRepo.markAttached).toHaveBeenCalledWith({ tx: true }, [fileId], ME);
  });

  it("someone else's upload cannot be used", async () => {
    uploadsRepo.findClaimable.mockResolvedValue(null);
    const err = await rejection(usersService.requestChange(as('caretaker'), parse(changeRequestBody, { field: 'photo', value: 'x', fileId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' })));
    expect(err.fieldErrors).toEqual({ fileId: 'profileChange.photo' });
    expect(repo.createChangeRequest).not.toHaveBeenCalled();
  });
});

/* ───────────── Notification preferences ───────────── */
describe('notification preferences', () => {
  it('fills missing fields from the role defaults and drops unknown ones', async () => {
    repo.findPreferences.mockResolvedValue({ notificationPreferences: { messages: false, injected: true } });
    expect(await usersService.preferences(as('family'))).toEqual({ careUpdates: true, visitReminders: true, prescriptions: true, messages: false, email: false });
    expect(await usersService.preferences(as('super_admin'))).toEqual({
      newSubmissions: true, criticalAlerts: true, missedVisits: true, registrations: true, prescriptions: true, messages: false, dailyDigestEmail: false,
    });
  });

  it("only accepts the caller's own preference shape, complete", async () => {
    const family = { careUpdates: false, visitReminders: true, prescriptions: true, messages: true, email: true };
    repo.savePreferences.mockImplementation(async (_db: unknown, _id: string, prefs: object) => ({ notificationPreferences: prefs }));
    expect(await usersService.savePreferences(as('family'), family)).toEqual(family);
    const wrongShape = await rejection(usersService.savePreferences(as('admin'), family));
    expect(wrongShape.code).toBe('VALIDATION_ERROR');
    expect(wrongShape.fieldErrors).toMatchObject({ newSubmissions: 'required' });
    const partial = await rejection(usersService.savePreferences(as('family'), { careUpdates: true }));
    expect(partial.fieldErrors).toMatchObject({ email: 'required' });
  });
});

/* ───────────── Devices ───────────── */
describe('push devices', () => {
  it('upserts by token for the caller', async () => {
    await usersService.registerDevice(as('caretaker'), parse(deviceBody, { token: 'tok-1', platform: 'android', appVersion: '1.2.0' }));
    expect(repo.upsertDevice).toHaveBeenCalledWith(fakeDb, ME, { token: 'tok-1', platform: 'android', deviceName: null, appVersion: '1.2.0' });
  });

  it('validates the registration', () => {
    expect(() => parse(deviceBody, { token: '', platform: 'symbian', appVersion: '1' })).toThrow(AppError);
  });

  it('removes only the caller’s own token', async () => {
    await usersService.unregisterDevice(as('family'), 'tok-1');
    expect(repo.deleteDevice).toHaveBeenCalledWith(fakeDb, ME, 'tok-1');
  });
});

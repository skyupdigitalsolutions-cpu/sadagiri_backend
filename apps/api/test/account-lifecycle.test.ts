import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext, RequestMeta } from '../src/common/context';
import { AppError } from '../src/common/errors';

const writeAudit = vi.hoisted(() => vi.fn());
const markSessionsRevoked = vi.hoisted(() => vi.fn());
vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});
vi.mock('../src/common/audit', () => ({ writeAudit }));
vi.mock('../src/modules/auth/session-revocation', () => ({ markSessionsRevoked, revocationOf: vi.fn(), onSessionsRevoked: vi.fn() }));

const { fakeDb, resetFakeDb, outboxEvents, notifications, uniqueViolation } = await import('./helpers/fake-db');
const { accountLifecycle } = await import('../src/modules/accounts/account-lifecycle');

const ADMIN: AuthContext = { userId: 'adadadad-adad-4ada-8ada-adadadadadad', role: 'admin', sessionId: 's-admin' };
const meta: RequestMeta = { requestId: 'req-1', ip: '10.0.0.1', userAgent: 'vitest', platform: 'web', language: 'en' };
const USER = '11111111-1111-4111-8111-111111111111';
const PATIENT = '22222222-2222-4222-8222-222222222222';
const LINK = '33333333-3333-4333-8333-333333333333';

const target = (over: Record<string, unknown> = {}) => ({ id: USER, name: 'Asha Nair', role: 'caretaker', accountStatus: 'pending_approval', familyLinks: [], ...over });
const familyTarget = (over: Record<string, unknown> = {}) =>
  target({ name: 'Priya Sharma', role: 'family', familyLinks: [{ id: LINK, status: 'pending', patientId: PATIENT, patient: { name: 'Lakshmi Devi' } }], ...over });

async function rejection(p: Promise<unknown>): Promise<AppError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  return err as AppError;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeDb();
  fakeDb.notification.create.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ id: 'n-1', read: false, link: null, createdAt: new Date('2026-12-24T10:00:00Z'), ...args.data }));
  fakeDb.session.findMany.mockResolvedValue([{ id: 'sess-1' }, { id: 'sess-2' }]);
});

/* ───────────── Approve ───────────── */
describe('approve', () => {
  it('activates a pending care team member, audits it and notifies them', async () => {
    fakeDb.user.findFirst.mockResolvedValue(target());
    expect(await accountLifecycle.approve(ADMIN, 'staff', USER, meta)).toEqual({ status: 'active' });

    // Only staff roles are found through /caretakers.
    expect((fakeDb.user.findFirst.mock.calls[0]![0] as unknown as { where: unknown }).where).toEqual({ id: USER, role: { in: ['caretaker', 'nurse', 'doctor'] } });
    // Compare-and-set on the current state.
    expect(fakeDb.user.updateMany).toHaveBeenCalledWith({
      where: { id: USER, accountStatus: 'pending_approval' },
      data: { accountStatus: 'active', approvedAt: expect.any(Date), approvedById: ADMIN.userId, rejectionReason: null, version: { increment: 1 } },
    });
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'approve', resource: 'user', resourceId: USER, performedById: ADMIN.userId });
    expect(notifications()).toEqual([expect.objectContaining({ recipientId: USER, type: 'account_approved', title: 'Account approved', body: 'You can now sign in' })]);
    // The notification goes out through the outbox, to the user's room.
    expect(outboxEvents()).toEqual([['notification:new', expect.objectContaining({ to: [`user:${USER}`] })]]);
  });

  it('approving twice → ALREADY_PROCESSED (409), nothing written', async () => {
    fakeDb.user.findFirst.mockResolvedValue(target({ accountStatus: 'active' }));
    const err = await rejection(accountLifecycle.approve(ADMIN, 'staff', USER, meta));
    expect(err.code).toBe('ALREADY_PROCESSED');
    expect(err.status).toBe(409);
    expect(err.details).toEqual({ status: 'active' });
    expect(fakeDb.user.updateMany).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it('two admins at once: the second compare-and-set finds nothing → ALREADY_PROCESSED', async () => {
    fakeDb.user.findFirst.mockResolvedValue(target());
    fakeDb.user.updateMany.mockResolvedValue({ count: 0 });
    expect((await rejection(accountLifecycle.approve(ADMIN, 'staff', USER, meta))).code).toBe('ALREADY_PROCESSED');
    expect(notifications()).toEqual([]);
  });

  it('a rejected registration cannot be approved', async () => {
    fakeDb.user.findFirst.mockResolvedValue(target({ accountStatus: 'rejected' }));
    expect((await rejection(accountLifecycle.approve(ADMIN, 'staff', USER, meta))).code).toBe('ALREADY_PROCESSED');
  });

  it('404 for an id that is not of this kind (a family account through /caretakers)', async () => {
    fakeDb.user.findFirst.mockResolvedValue(null);
    expect((await rejection(accountLifecycle.approve(ADMIN, 'staff', USER, meta))).code).toBe('NOT_FOUND');
  });

  it('family: activates the user and the pending link to the patient', async () => {
    fakeDb.user.findFirst.mockResolvedValue(familyTarget());
    await accountLifecycle.approve(ADMIN, 'family', USER, meta);
    expect((fakeDb.user.findFirst.mock.calls[0]![0] as unknown as { where: unknown }).where).toEqual({ id: USER, role: { in: ['family'] } });
    expect(fakeDb.familyLink.updateMany).toHaveBeenCalledWith({ where: { id: LINK, status: 'pending' }, data: { status: 'active', linkedAt: expect.any(Date), approvedById: ADMIN.userId } });
    expect(fakeDb.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: USER, accountStatus: 'pending_approval' } }));
    expect(notifications()[0]).toMatchObject({ type: 'account_approved', body: 'You can now sign in and follow Lakshmi Devi’s care' });
  });

  it('family: FAMILY_LIMIT_REACHED when the patient already has an active family member', async () => {
    fakeDb.user.findFirst.mockResolvedValue(familyTarget());
    fakeDb.familyLink.count.mockResolvedValue(1);
    const err = await rejection(accountLifecycle.approve(ADMIN, 'family', USER, meta));
    expect(err.code).toBe('FAMILY_LIMIT_REACHED');
    expect(fakeDb.user.updateMany).not.toHaveBeenCalled();
    // and when the one-per-patient index catches a race
    fakeDb.familyLink.count.mockResolvedValue(0);
    fakeDb.familyLink.updateMany.mockRejectedValueOnce(await uniqueViolation());
    expect((await rejection(accountLifecycle.approve(ADMIN, 'family', USER, meta))).code).toBe('FAMILY_LIMIT_REACHED');
  });
});

/* ───────────── Reject ───────────── */
describe('reject', () => {
  it('stores the reason, rejects the pending link and tells the applicant why', async () => {
    fakeDb.user.findFirst.mockResolvedValue(familyTarget());
    const reason = 'Relationship proof is unreadable. Please upload a clearer copy';
    expect(await accountLifecycle.reject(ADMIN, 'family', USER, reason, meta)).toEqual({ status: 'rejected' });
    expect(fakeDb.user.updateMany).toHaveBeenCalledWith({
      where: { id: USER, accountStatus: 'pending_approval' },
      data: { accountStatus: 'rejected', rejectionReason: reason, approvedAt: null, approvedById: null, version: { increment: 1 } },
    });
    expect(fakeDb.familyLink.updateMany).toHaveBeenCalledWith({ where: { familyUserId: USER, status: 'pending' }, data: { status: 'rejected', rejectionReason: reason } });
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'reject', changes: { reason } });
    expect(notifications()).toEqual([expect.objectContaining({ recipientId: USER, type: 'account_rejected', body: reason })]);
  });

  it('only pending registrations: rejecting twice → ALREADY_PROCESSED', async () => {
    fakeDb.user.findFirst.mockResolvedValue(target({ accountStatus: 'rejected' }));
    expect((await rejection(accountLifecycle.reject(ADMIN, 'staff', USER, 'Duplicate registration, already rejected', meta))).code).toBe('ALREADY_PROCESSED');
  });
});

/* ───────────── Deactivate / reactivate ───────────── */
describe('deactivate', () => {
  it('ends every session, emits account:deactivated (then disconnect) and audits the change', async () => {
    fakeDb.user.findFirst.mockResolvedValue(target({ accountStatus: 'active' }));
    expect(await accountLifecycle.deactivate(ADMIN, 'staff', USER, meta)).toEqual({ status: 'deactivated' });

    expect(fakeDb.user.updateMany).toHaveBeenCalledWith({ where: { id: USER, accountStatus: { in: ['active', 'locked'] } }, data: { accountStatus: 'deactivated', lockUntil: null, version: { increment: 1 } } });
    expect(fakeDb.session.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['sess-1', 'sess-2'] }, revokedAt: null }, data: { revokedAt: expect.any(Date) } });
    expect(outboxEvents()).toEqual([['account:deactivated', { to: [`user:${USER}`], data: {}, then: 'disconnect' }]]);
    // After commit: access tokens of those sessions stop working at once (ACCOUNT_DEACTIVATED).
    expect(markSessionsRevoked).toHaveBeenCalledWith(['sess-1', 'sess-2'], 'deactivated');
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'status_change', changes: { accountStatus: { from: 'active', to: 'deactivated' }, sessionsEnded: 2 } });
  });

  it('a second deactivate is answered the same, without new records', async () => {
    fakeDb.user.findFirst.mockResolvedValue(target({ accountStatus: 'deactivated' }));
    expect(await accountLifecycle.deactivate(ADMIN, 'staff', USER, meta)).toEqual({ status: 'deactivated' });
    expect(fakeDb.user.updateMany).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
    expect(markSessionsRevoked).not.toHaveBeenCalled();
  });

  it('a pending registration is approved or rejected, not deactivated → CONFLICT', async () => {
    fakeDb.user.findFirst.mockResolvedValue(target());
    expect((await rejection(accountLifecycle.deactivate(ADMIN, 'staff', USER, meta))).code).toBe('CONFLICT');
  });

  it('reactivate: deactivated → active, sign-in attempts reset', async () => {
    fakeDb.user.findFirst.mockResolvedValue(target({ accountStatus: 'deactivated' }));
    expect(await accountLifecycle.reactivate(ADMIN, 'family', USER, meta)).toEqual({ status: 'active' });
    expect(fakeDb.user.updateMany).toHaveBeenCalledWith({ where: { id: USER, accountStatus: 'deactivated' }, data: { accountStatus: 'active', loginAttempts: 0, lockUntil: null, version: { increment: 1 } } });
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'status_change', changes: { accountStatus: { from: 'deactivated', to: 'active' } } });
  });

  it('reactivate refuses a rejected account (CONFLICT)', async () => {
    fakeDb.user.findFirst.mockResolvedValue(target({ accountStatus: 'rejected' }));
    expect((await rejection(accountLifecycle.reactivate(ADMIN, 'staff', USER, meta))).code).toBe('CONFLICT');
  });
});

/* ───────────── Unlink ───────────── */
describe('unlink', () => {
  it('removes the link, ends the sessions with ACCESS_REVOKED, emits family:access-revoked and notifies', async () => {
    fakeDb.user.findFirst.mockResolvedValue(familyTarget({ accountStatus: 'active', familyLinks: [{ id: LINK, status: 'active', patientId: PATIENT, patient: { name: 'Lakshmi Devi' } }] }));
    await accountLifecycle.unlink(ADMIN, USER, meta);

    expect(fakeDb.familyLink.updateMany).toHaveBeenCalledWith({ where: { id: LINK, status: 'active' }, data: { status: 'removed', removedAt: expect.any(Date) } });
    expect(outboxEvents()).toEqual([
      ['family:access-revoked', { to: [`user:${USER}`], data: { patientId: PATIENT }, then: 'disconnect' }],
      ['notification:new', expect.objectContaining({ to: [`user:${USER}`] })],
    ]);
    expect(notifications()[0]).toMatchObject({ type: 'access_removed', title: 'Access removed' });
    expect(markSessionsRevoked).toHaveBeenCalledWith(['sess-1', 'sess-2'], 'access_revoked');
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({ action: 'delete', resource: 'user', changes: { familyLink: { patientId: PATIENT, from: 'active', to: 'removed' } } });
  });

  it('404 when there is no link left to remove', async () => {
    fakeDb.user.findFirst.mockResolvedValue(familyTarget({ accountStatus: 'active', familyLinks: [] }));
    expect((await rejection(accountLifecycle.unlink(ADMIN, USER, meta))).code).toBe('NOT_FOUND');
  });
});

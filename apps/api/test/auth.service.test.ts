import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { RequestMeta } from '../src/common/context';
import { AppError } from '../src/common/errors';

/* ---------- Mocks: no database, no SMS ---------- */
const repo = vi.hoisted(() => ({
  findByMobileForLogin: vi.fn(),
  findByMobile: vi.fn(),
  findWithPassword: vi.fn(),
  findSessionUser: vi.fn(),
  incrementLoginAttempts: vi.fn(),
  lock: vi.fn(),
  recordLogin: vi.fn(),
  setPassword: vi.fn(),
  createSession: vi.fn(),
  findSession: vi.fn(),
  rotateSession: vi.fn(),
  revokeSessions: vi.fn(),
}));
const fakeDb = vi.hoisted(() => ({ $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({})) }));
const enqueue = vi.hoisted(() => vi.fn());
const writeAudit = vi.hoisted(() => vi.fn());

vi.mock('../src/modules/auth/auth.repository', () => ({ authRepository: repo, sessionUserSelect: {} }));
vi.mock('../src/config/database', () => ({ getDb: () => fakeDb }));
vi.mock('../src/common/audit', () => ({ writeAudit }));
vi.mock('../src/jobs/queue', () => ({ enqueue, registerJob: vi.fn() }));

const { authService } = await import('../src/modules/auth/auth.service');
const { hashPassword } = await import('../src/modules/auth/password');
const { verifyAccessToken, newRefreshToken, signAccessToken } = await import('../src/modules/auth/tokens');
const { sha256Hex } = await import('../src/common/utils/crypto');
const { markSessionsRevoked } = await import('../src/modules/auth/session-revocation');
const { createApp } = await import('../src/app');

/* ---------- Fixtures ---------- */
const USER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const MOBILE = '+919000000001';
const PASSWORD = 'Admin@123';
let passwordHash = '';
let ipCounter = 0;

/** A fresh IP per call keeps the per-IP limiters out of the way. */
const meta = (over: Partial<RequestMeta> = {}): RequestMeta => ({
  requestId: 'req-test-1',
  ip: `10.0.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`,
  userAgent: 'vitest',
  platform: 'web',
  language: 'en',
  ...over,
});

const userRow = (over: Record<string, unknown> = {}) => ({
  id: USER_ID,
  name: 'Super Admin',
  role: 'super_admin',
  mobile: MOBILE,
  email: null,
  accountStatus: 'active',
  photoUploadId: null,
  familyLinks: [],
  passwordHash,
  loginAttempts: 0,
  lockUntil: null,
  ...over,
});

async function rejection(p: Promise<unknown>): Promise<AppError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  return err as AppError;
}

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

beforeEach(() => {
  vi.clearAllMocks();
  repo.revokeSessions.mockResolvedValue([]);
  repo.createSession.mockResolvedValue({ id: SESSION_ID });
  repo.recordLogin.mockResolvedValue({ id: USER_ID });
});

/* ───────────── Login ───────────── */
describe('login', () => {
  it('rejects an unknown mobile with INVALID_CREDENTIALS', async () => {
    repo.findByMobileForLogin.mockResolvedValue(null);
    const err = await rejection(authService.login({ mobile: MOBILE, password: 'x', rememberMe: false }, meta()));
    expect(err.code).toBe('INVALID_CREDENTIALS');
    expect(err.status).toBe(401);
  });

  it('counts a wrong password and answers INVALID_CREDENTIALS', async () => {
    repo.findByMobileForLogin.mockResolvedValue(userRow());
    repo.incrementLoginAttempts.mockResolvedValue(1);
    const err = await rejection(authService.login({ mobile: MOBILE, password: 'Wrong@123', rememberMe: false }, meta()));
    expect(err.code).toBe('INVALID_CREDENTIALS');
    expect(repo.incrementLoginAttempts).toHaveBeenCalledWith(fakeDb, USER_ID);
    expect(repo.lock).not.toHaveBeenCalled();
  });

  it('locks the account for 30 minutes on the 10th consecutive wrong password', async () => {
    repo.findByMobileForLogin.mockResolvedValue(userRow());
    repo.incrementLoginAttempts.mockResolvedValue(10);
    const before = Date.now();
    const err = await rejection(authService.login({ mobile: MOBILE, password: 'Wrong@123', rememberMe: false }, meta()));
    expect(err.code).toBe('ACCOUNT_LOCKED');
    expect(err.status).toBe(403);
    const [, , until, setLocked] = repo.lock.mock.calls[0]!;
    expect(setLocked).toBe(true);
    expect((until as Date).getTime() - before).toBeGreaterThanOrEqual(30 * 60_000 - 1000);
  });

  it('does not even check the password while locked', async () => {
    repo.findByMobileForLogin.mockResolvedValue(userRow({ accountStatus: 'locked', lockUntil: new Date(Date.now() + 60_000) }));
    const err = await rejection(authService.login({ mobile: MOBILE, password: PASSWORD, rememberMe: false }, meta()));
    expect(err.code).toBe('ACCOUNT_LOCKED');
    expect(err.details).toHaveProperty('lockedUntil');
    expect(repo.incrementLoginAttempts).not.toHaveBeenCalled();
  });

  it.each([
    ['pending_approval', 'PENDING_APPROVAL'],
    ['rejected', 'ACCOUNT_REJECTED'],
    ['deactivated', 'ACCOUNT_DEACTIVATED'],
  ])('reports %s only after a correct password (%s)', async (status, code) => {
    repo.findByMobileForLogin.mockResolvedValue(userRow({ accountStatus: status }));
    const err = await rejection(authService.login({ mobile: MOBILE, password: PASSWORD, rememberMe: false }, meta()));
    expect(err.code).toBe(code);
    expect(repo.createSession).not.toHaveBeenCalled();
  });

  it('signs in: access token, rotating refresh token stored as a hash, SessionUser, audit', async () => {
    repo.findByMobileForLogin.mockResolvedValue(userRow());
    const out = await authService.login({ mobile: MOBILE, password: PASSWORD, rememberMe: true }, meta());

    expect(out.body.expiresIn).toBe(900);
    expect(out.body.user).toEqual({ _id: USER_ID, fullName: 'Super Admin', role: 'super_admin', mobile: MOBILE, accountStatus: 'active', avatarUrl: null });
    const claims = await verifyAccessToken(out.body.token);
    expect(claims).toMatchObject({ userId: USER_ID, role: 'super_admin' });

    const session = repo.createSession.mock.calls[0]![1] as { id: string; refreshTokenHash: string; rememberMe: boolean; platform: string };
    expect(claims.sessionId).toBe(session.id);
    expect(out.body.refreshToken.startsWith(`${session.id}.`)).toBe(true);
    expect(session.refreshTokenHash).toBe(sha256Hex(out.body.refreshToken));
    expect(session).toMatchObject({ rememberMe: true, platform: 'web' });
    expect(out.cookieMaxAgeMs).toBe(30 * 86_400_000);
    expect(writeAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'login', resourceId: USER_ID }), expect.anything());
  });

  it('unlocks an account whose lock has run out', async () => {
    repo.findByMobileForLogin.mockResolvedValue(userRow({ accountStatus: 'locked', lockUntil: new Date(Date.now() - 1000) }));
    const out = await authService.login({ mobile: MOBILE, password: PASSWORD, rememberMe: false }, meta());
    expect(out.body.user.accountStatus).toBe('active');
    expect(repo.recordLogin.mock.calls[0]![2]).toMatchObject({ unlock: true });
    expect(out.cookieMaxAgeMs).toBeNull();
  });
});

/* ───────────── Refresh ───────────── */
describe('refresh-token', () => {
  const liveSession = (hash: string, over: Record<string, unknown> = {}) => ({
    id: SESSION_ID,
    userId: USER_ID,
    refreshTokenHash: hash,
    rememberMe: false,
    lastUsedAt: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 86_400_000),
    revokedAt: null,
    user: { role: 'super_admin', accountStatus: 'active' },
    ...over,
  });

  it('401 without a token', async () => {
    expect((await rejection(authService.refresh(undefined, meta()))).code).toBe('UNAUTHORIZED');
    expect((await rejection(authService.refresh('garbage', meta()))).code).toBe('UNAUTHORIZED');
  });

  it('rotates the token (compare-and-swap on the old hash)', async () => {
    const current = newRefreshToken(SESSION_ID);
    repo.findSession.mockResolvedValue(liveSession(current.hash));
    repo.rotateSession.mockResolvedValue(true);
    repo.findSessionUser.mockResolvedValue(userRow());

    const out = await authService.refresh(current.token, meta());
    expect(out.body.refreshToken).not.toBe(current.token);
    const [, sid, from, to] = repo.rotateSession.mock.calls[0]!;
    expect(sid).toBe(SESSION_ID);
    expect(from).toBe(current.hash);
    expect(to).toBe(sha256Hex(out.body.refreshToken));
    expect((await verifyAccessToken(out.body.token)).sessionId).toBe(SESSION_ID);
  });

  it('a reused (already rotated) token revokes every session of the user', async () => {
    const old = newRefreshToken(SESSION_ID);
    const current = newRefreshToken(SESSION_ID);
    repo.findSession.mockResolvedValue(liveSession(current.hash));
    repo.revokeSessions.mockResolvedValue([SESSION_ID, '33333333-3333-4333-8333-333333333333']);

    const err = await rejection(authService.refresh(old.token, meta()));
    expect(err.code).toBe('UNAUTHORIZED');
    expect(repo.revokeSessions).toHaveBeenCalledWith(fakeDb, USER_ID);
    expect(repo.rotateSession).not.toHaveBeenCalled();
  });

  it('two tabs refreshing at once is not treated as theft (grace window)', async () => {
    const old = newRefreshToken(SESSION_ID);
    const current = newRefreshToken(SESSION_ID);
    repo.findSession.mockResolvedValue(liveSession(current.hash, { lastUsedAt: new Date() }));
    expect((await rejection(authService.refresh(old.token, meta()))).code).toBe('UNAUTHORIZED');
    expect(repo.revokeSessions).not.toHaveBeenCalled();
  });

  it('a deactivated user gets ACCOUNT_DEACTIVATED and loses the session', async () => {
    const current = newRefreshToken(SESSION_ID);
    repo.findSession.mockResolvedValue(liveSession(current.hash, { user: { role: 'admin', accountStatus: 'deactivated' } }));
    const err = await rejection(authService.refresh(current.token, meta()));
    expect(err.code).toBe('ACCOUNT_DEACTIVATED');
    expect(repo.revokeSessions).toHaveBeenCalledWith(fakeDb, USER_ID, { only: [SESSION_ID] });
  });

  it('revoked or expired sessions are refused', async () => {
    const current = newRefreshToken(SESSION_ID);
    repo.findSession.mockResolvedValue(liveSession(current.hash, { revokedAt: new Date() }));
    expect((await rejection(authService.refresh(current.token, meta()))).code).toBe('UNAUTHORIZED');
    repo.findSession.mockResolvedValue(liveSession(current.hash, { expiresAt: new Date(Date.now() - 1) }));
    expect((await rejection(authService.refresh(current.token, meta()))).code).toBe('UNAUTHORIZED');
  });
});

/* ───────────── Forgot password → OTP → reset ───────────── */
describe('password reset with OTP', () => {
  const mobile = '+919876543210';

  it('answers the same whether or not the number exists, and sends a code only to real accounts', async () => {
    repo.findByMobile.mockResolvedValueOnce(null);
    const unknown = await authService.forgotPassword('+919811111111', meta());
    repo.findByMobile.mockResolvedValueOnce({ id: USER_ID, accountStatus: 'active' });
    const known = await authService.forgotPassword(mobile, meta());

    expect(Object.keys(unknown).sort()).toEqual(Object.keys(known).sort());
    expect(known).toMatchObject({ expiresIn: 600, resendIn: 60, maskedMobile: '+91 98••• ••210' });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]![0]).toBe('sms.send');
  });

  it('wrong code → INVALID_OTP with attemptsLeft; right code → reset token; token works once', async () => {
    const m = '+919844444444';
    repo.findByMobile.mockResolvedValue({ id: USER_ID, accountStatus: 'active' });
    await authService.forgotPassword(m, meta());
    const code = (enqueue.mock.calls[0]![1] as { params: { otp: string } }).params.otp;
    expect(code).toMatch(/^\d{6}$/);

    const wrong = code === '000000' ? '111111' : '000000';
    const err = await rejection(authService.verifyOtp(m, wrong));
    expect(err.code).toBe('INVALID_OTP');
    expect(err.details).toEqual({ attemptsLeft: 2 });

    const ok = await authService.verifyOtp(m, code);
    expect(ok.expiresIn).toBe(300);
    // The code is consumed.
    expect((await rejection(authService.verifyOtp(m, code))).code).toBe('OTP_EXPIRED');

    repo.findWithPassword.mockResolvedValue({ id: USER_ID, name: 'A', role: 'admin', accountStatus: 'locked', passwordHash });
    repo.revokeSessions.mockResolvedValue([SESSION_ID]);
    const done = await authService.resetPassword(ok.resetToken, 'NewPass@456', meta());
    expect(done.message).toMatch(/Password changed/);
    expect(repo.setPassword.mock.calls[0]![3]).toEqual({ unlock: true });
    expect(repo.revokeSessions).toHaveBeenCalledWith({}, USER_ID);

    expect((await rejection(authService.resetPassword(ok.resetToken, 'NewPass@456', meta()))).code).toBe('OTP_EXPIRED');
  });

  it('three wrong codes burn the code', async () => {
    const m = '+919822222222';
    repo.findByMobile.mockResolvedValueOnce({ id: USER_ID, accountStatus: 'active' });
    await authService.forgotPassword(m, meta());
    const code = (enqueue.mock.calls.at(-1)![1] as { params: { otp: string } }).params.otp;
    const wrong = code === '000000' ? '111111' : '000000';
    expect((await rejection(authService.verifyOtp(m, wrong))).details).toEqual({ attemptsLeft: 2 });
    expect((await rejection(authService.verifyOtp(m, wrong))).details).toEqual({ attemptsLeft: 1 });
    expect((await rejection(authService.verifyOtp(m, wrong))).details).toEqual({ attemptsLeft: 0 });
    expect((await rejection(authService.verifyOtp(m, code))).code).toBe('OTP_EXPIRED');
  });

  it('a tampered reset token is refused', async () => {
    expect((await rejection(authService.resetPassword('not.a.jwt', 'NewPass@456', meta()))).code).toBe('OTP_EXPIRED');
  });

  it('three requests per hour per number, then OTP_LIMIT (the 60 s cooldown does not count)', async () => {
    const m = '+919833333333';
    repo.findByMobile.mockResolvedValue(null);
    const { kv } = await import('../src/infra/kv');
    const { hmacHex } = await import('../src/common/utils/crypto');
    for (let i = 0; i < 3; i++) {
      await authService.forgotPassword(m, meta());
      await kv().del(`fc:otp-cooldown:${hmacHex(m)}`);
    }
    const err = await rejection(authService.forgotPassword(m, meta()));
    expect(err.code).toBe('OTP_LIMIT');
    expect(err.status).toBe(429);
  });
});

/* ───────────── Change password ───────────── */
describe('change password', () => {
  const auth = { userId: USER_ID, role: 'admin' as const, sessionId: SESSION_ID };

  beforeEach(() => {
    repo.findWithPassword.mockResolvedValue({ id: USER_ID, name: 'A', role: 'admin', accountStatus: 'active', passwordHash });
  });

  it('wrong current password → WRONG_PASSWORD with fieldErrors.currentPassword = password.current', async () => {
    const err = await rejection(authService.changePassword(auth, 'Nope@1234', 'NewPass@456', meta()));
    expect(err.code).toBe('WRONG_PASSWORD');
    expect(err.fieldErrors).toEqual({ currentPassword: 'password.current' });
  });

  it('same password → SAME_PASSWORD with fieldErrors.newPassword = password.same', async () => {
    const err = await rejection(authService.changePassword(auth, PASSWORD, PASSWORD, meta()));
    expect(err.code).toBe('SAME_PASSWORD');
    expect(err.fieldErrors).toEqual({ newPassword: 'password.same' });
  });

  it('changes the password and signs out every other session', async () => {
    const out = await authService.changePassword(auth, PASSWORD, 'NewPass@456', meta());
    expect(out.message).toBe('Password changed');
    expect(repo.revokeSessions).toHaveBeenCalledWith({}, USER_ID, { except: SESSION_ID });
    expect(writeAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'password_change' }), expect.anything());
  });
});

/* ───────────── HTTP layer ───────────── */
describe('HTTP', () => {
  const { app } = createApp();

  it('validation errors use the envelope with validation keys', async () => {
    const res = await request(app).post('/api/v1/auth/login').set('X-Request-ID', 'req-abc-12345').send({ mobile: '12', password: '' });
    expect(res.status).toBe(400);
    expect(res.headers['x-request-id']).toBe('req-abc-12345');
    expect(res.body).toEqual({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Request validation failed', fieldErrors: { mobile: 'mobile.invalid', password: 'required' }, requestId: 'req-abc-12345' },
    });
  });

  it('malformed JSON → 400 VALIDATION_ERROR', async () => {
    const res = await request(app).post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{"mobile":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('web sign-in sets an httpOnly refresh cookie scoped to /api/v1/auth; mobile does not', async () => {
    repo.findByMobileForLogin.mockResolvedValue(userRow());
    const web = await request(app).post('/api/v1/auth/login').set('X-Forwarded-For', '1.1.1.1').send({ mobile: '9000000001', password: PASSWORD, rememberMe: false });
    expect(web.status).toBe(200);
    expect(web.body.success).toBe(true);
    const cookie = String(web.headers['set-cookie']);
    expect(cookie).toMatch(/fc_rt=/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth/);
    expect(cookie).toMatch(/SameSite=Strict/);
    // the mobile number was normalised to E.164 before lookup
    expect(repo.findByMobileForLogin).toHaveBeenLastCalledWith(fakeDb, MOBILE);

    const mobile = await request(app).post('/api/v1/auth/login').set('X-Platform', 'android').send({ mobile: MOBILE, password: PASSWORD, rememberMe: false });
    expect(mobile.status).toBe(200);
    expect(mobile.headers['set-cookie']).toBeUndefined();
  });

  it('an access token of a revoked session is refused', async () => {
    const sid = '44444444-4444-4444-8444-444444444444';
    const token = await signAccessToken({ userId: USER_ID, role: 'admin', sessionId: sid });
    const ok = await request(app).put('/api/v1/users/me/change-password').set('Authorization', `Bearer ${token}`).send({});
    expect(ok.status).toBe(400); // got past auth to validation
    await markSessionsRevoked([sid]);
    const res = await request(app).put('/api/v1/users/me/change-password').set('Authorization', `Bearer ${token}`).send({});
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('role check comes from the contract: a family token cannot reach an admin-only route', async () => {
    // Every mounted auth route is public or `any`, so check the guard directly.
    const { roleAllowed } = await import('../src/common/middleware/auth');
    expect(roleAllowed('family', ['admin'])).toBe(false);
    expect(roleAllowed('super_admin', ['admin'])).toBe(true);
    expect(roleAllowed('nurse', ['staff'])).toBe(true);
    expect(roleAllowed('admin', ['super_admin'])).toBe(false);
    expect(roleAllowed('family', ['any'])).toBe(true);
  });
});

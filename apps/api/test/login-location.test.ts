import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { distanceMeters, type LoginLocation } from '@fc/contracts';
import type { RequestMeta } from '../src/common/context';
import { AppError } from '../src/common/errors';

/* Caretaker sign-in location (ADR 0016): the rule at sign-in and at the first refresh of each India day. */

vi.mock('../src/config/database', async () => {
  const { fakeDb } = await import('./helpers/fake-db');
  return { getDb: () => fakeDb };
});

const { fakeDb, resetFakeDb } = await import('./helpers/fake-db');
const { authService, authLimits } = await import('../src/modules/auth/auth.service');
const { hashPassword } = await import('../src/modules/auth/password');
const { newRefreshToken, signAccessToken } = await import('../src/modules/auth/tokens');
const { settingsService } = await import('../src/modules/settings/settings.service');
const { loginLocationService, nextIndiaMidnight } = await import('../src/modules/login-location/login-location.service');
const { caretakerSocketCloseAt } = await import('../src/realtime/gateway');
const { createApp } = await import('../src/app');

/* ---------- Fixtures ---------- */
const CARETAKER = '11111111-1111-4111-8111-111111111111';
const NURSE = '33333333-3333-4333-8333-333333333333';
const ADMIN = '44444444-4444-4444-8444-444444444444';
const SESSION = '22222222-2222-4222-8222-222222222222';
const PATIENT = '55555555-5555-4555-8555-555555555555';
const PASSWORD = 'Care@2027x';
const HOUSE = { lat: 12.9716, lng: 77.5946 };
/** A point `m` metres north of the house. */
const north = (m: number) => ({ lat: HOUSE.lat + m / 111_194.93, lng: HOUSE.lng });
const at = (m: number, accuracy: number | null = 15, extra: Partial<LoginLocation> = {}): LoginLocation => ({ ...north(m), accuracy, ...extra });

let passwordHash = '';
let ip = 0;
const meta = (over: Partial<RequestMeta> = {}): RequestMeta => ({ requestId: 'req', ip: `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`, userAgent: 'vitest', platform: 'android', language: 'en', ...over });

/* ---------- A small stateful stand-in for the two new tables ---------- */
const dec = (n: number) => ({ toNumber: () => n });
interface PlaceState {
  userId: string;
  latitude: ReturnType<typeof dec> | null;
  longitude: ReturnType<typeof dec> | null;
  accuracyM: number | null;
  lockedAt: Date | null;
  allowedUntil: Date | null;
}
let place: PlaceState | null = null;
let checks: Array<Record<string, unknown>> = [];
let role = 'caretaker';
let settings: Record<string, unknown> | null = null;
let session: { locationCheckedOn: Date | null; refreshTokenHash: string } = { locationCheckedOn: null, refreshTokenHash: '' };

function wireTables() {
  fakeDb.caretakerLoginLocation.findUnique.mockImplementation(async () => (place ? { ...place } : null));
  fakeDb.caretakerLoginLocation.createMany.mockImplementation(async (args: { data: Array<Record<string, unknown>> }) => {
    if (place) return { count: 0 };
    const d = args.data[0]!;
    place = { userId: d.userId as string, latitude: dec(d.latitude as number), longitude: dec(d.longitude as number), accuracyM: d.accuracyM as number, lockedAt: d.lockedAt as Date, allowedUntil: null };
    return { count: 1 };
  });
  fakeDb.caretakerLoginLocation.updateMany.mockImplementation(async (args: { where: { lockedAt?: null }; data: Record<string, unknown> }) => {
    if (!place) return { count: 0 };
    if ('lockedAt' in args.where && place.lockedAt !== null) return { count: 0 };
    const d = args.data;
    place = {
      ...place,
      latitude: d.latitude === null ? null : dec(d.latitude as number),
      longitude: d.longitude === null ? null : dec(d.longitude as number),
      accuracyM: (d.accuracyM as number | null) ?? null,
      lockedAt: (d.lockedAt as Date | null) ?? null,
    };
    return { count: 1 };
  });
  fakeDb.caretakerLoginLocation.upsert.mockImplementation(async (args: { create: { userId: string; allowedUntil: Date }; update: { allowedUntil: Date } }) => {
    place = place ? { ...place, allowedUntil: args.update.allowedUntil } : { userId: args.create.userId, latitude: null, longitude: null, accuracyM: null, lockedAt: null, allowedUntil: args.create.allowedUntil };
    return { ...place };
  });
  fakeDb.loginLocationCheck.create.mockImplementation(async (args: { data: Record<string, unknown> }) => {
    checks.push(args.data);
    return { id: `c${checks.length}` };
  });
  fakeDb.setting.findMany.mockImplementation(async () => (settings ? [{ key: 'system', value: settings }] : []));
  // Users: the one being signed in (by mobile) or looked up by id.
  fakeDb.user.findUnique.mockImplementation(async (args: { where: { id?: string; mobile?: string } }) => {
    const id = args.where.id ?? CARETAKER;
    const r = args.where.mobile ? role : id === CARETAKER ? 'caretaker' : id === NURSE ? 'nurse' : 'admin';
    return {
      id,
      name: 'Asha',
      role: r,
      mobile: '+919000200011',
      email: null,
      accountStatus: 'active',
      photoUpload: null,
      familyLinks: r === 'family' ? [{ patient: { id: PATIENT, name: 'Lakshmi' } }] : [],
      passwordHash,
      loginAttempts: 0,
      lockUntil: null,
    };
  });
  fakeDb.session.findUnique.mockImplementation(async () => ({
    id: SESSION,
    userId: CARETAKER,
    refreshTokenHash: session.refreshTokenHash,
    rememberMe: true,
    lastUsedAt: new Date(Date.now() - 3_600_000),
    expiresAt: new Date(Date.now() + 86_400_000),
    revokedAt: null,
    locationCheckedOn: session.locationCheckedOn,
    user: { role: 'caretaker', accountStatus: 'active' },
  }));
}

async function rejection(p: Promise<unknown>): Promise<AppError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  return err as AppError;
}
const login = (location?: LoginLocation, lockLocation?: boolean, m = meta()) =>
  authService.login({ mobile: '+919000200011', password: PASSWORD, rememberMe: true, ...(location ? { location } : {}), ...(lockLocation === undefined ? {} : { lockLocation }) }, m);
const lockHouse = () => {
  place = { userId: CARETAKER, latitude: dec(HOUSE.lat), longitude: dec(HOUSE.lng), accuracyM: 12, lockedAt: new Date('2027-01-01T04:00:00Z'), allowedUntil: null };
};
const useSettings = (s: Record<string, unknown> | null) => {
  settings = s;
  settingsService.invalidate();
};
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});
beforeEach(() => {
  resetFakeDb();
  place = null;
  checks = [];
  role = 'caretaker';
  useSettings(null);
  session = { locationCheckedOn: null, refreshTokenHash: '' };
  wireTables();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('first sign-in: lock the place', () => {
  it('asks for the location, then for the lock; neither is recorded or gives a token', async () => {
    expect((await rejection(login())).code).toBe('LOCATION_REQUIRED');
    const notLocked = await rejection(login(at(0)));
    expect(notLocked.code).toBe('LOCATION_NOT_LOCKED');
    expect(notLocked.status).toBe(403);
    expect(checks).toHaveLength(0);
    expect(fakeDb.session.create).not.toHaveBeenCalled();
  });

  it('locking needs 50 m accuracy or better, then saves the place and signs in', async () => {
    const weak = await rejection(login(at(0, 60), true));
    expect(weak.code).toBe('LOCATION_INACCURATE');
    expect(weak.details).toEqual({ accuracyMeters: 60, requiredMeters: 50 });
    expect(place).toBeNull();

    const out = await login(at(0, 20), true);
    expect(out.body.token).toBeTruthy();
    expect(place?.latitude?.toNumber()).toBeCloseTo(HOUSE.lat, 6);
    expect(checks.map((c) => c.result)).toEqual(['inaccurate', 'locked']);
    expect(out.body.user.loginLocation).toMatchObject({ required: true, checkedOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(out.body.user.loginLocation?.lockedAt).toBeTruthy();
    expect(JSON.stringify(out.body.user)).not.toContain(String(HOUSE.lat)); // never coordinates to the app
    const created = fakeDb.session.create.mock.calls[0]![0] as unknown as { data: { locationCheckedOn: Date } };
    expect(created.data.locationCheckedOn).toBeInstanceOf(Date);
  });

  it('a second lock never moves the place (lockLocation is ignored once locked)', async () => {
    await login(at(0, 20), true);
    const far = await rejection(login(at(800, 10), true));
    expect(far.code).toBe('LOCATION_OUTSIDE');
    await login(at(30, 10), true); // near: an ordinary pass
    expect(place?.latitude?.toNumber()).toBeCloseTo(HOUSE.lat, 6);
    expect(checks.map((c) => c.result)).toEqual(['locked', 'outside', 'passed']);
  });

  it('two lock requests at the same moment create one place', async () => {
    const both = [at(0, 10), at(40, 10)].map((location) => loginLocationService.enforce(CARETAKER, 'sign_in', { location, lockLocation: true }));
    const results = await Promise.allSettled(both);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(fakeDb.caretakerLoginLocation.createMany).toHaveBeenCalledTimes(2); // both tried: one statement won
    expect(place?.latitude?.toNumber()).toBeCloseTo(HOUSE.lat, 6);
    expect(checks.filter((c) => c.result === 'locked')).toHaveLength(1);
    expect(checks.filter((c) => c.result === 'passed')).toHaveLength(1);
  });
});

describe('signing in at the place', () => {
  beforeEach(lockHouse);

  it('99 m passes, 101 m is refused with the distance; accuracy is not added to the radius', async () => {
    expect(distanceMeters(north(99), HOUSE)).toBe(99);
    expect(distanceMeters(north(101), HOUSE)).toBe(101);
    await login(at(99, 80));
    const err = await rejection(login(at(101, 80)));
    expect(err.code).toBe('LOCATION_OUTSIDE');
    expect(err.details).toEqual({ distanceMeters: 101, radiusMeters: 100 });
    expect(checks.map((c) => [c.result, c.distanceM])).toEqual([['passed', 99], ['outside', 101]]);
  });

  it('refuses a weak or missing accuracy and a mocked location, and records them', async () => {
    await login(at(0, 100)); // exactly 100 m accuracy is fine
    expect((await rejection(login(at(0, 101)))).code).toBe('LOCATION_INACCURATE');
    expect((await rejection(login(at(0, null)))).code).toBe('LOCATION_INACCURATE');
    expect((await rejection(login(at(0, 5, { mocked: true })))).code).toBe('LOCATION_MOCKED');
    expect(checks.map((c) => c.result)).toEqual(['passed', 'inaccurate', 'inaccurate', 'mocked']);
  });

  it('a wrong password says nothing about location and records nothing', async () => {
    fakeDb.user.update.mockResolvedValue({ loginAttempts: 1 });
    const err = await rejection(authService.login({ mobile: '+919000200011', password: 'Wrong@2027', rememberMe: false }, meta()));
    expect(err.code).toBe('INVALID_CREDENTIALS');
    expect(checks).toHaveLength(0);
    expect(fakeDb.caretakerLoginLocation.findUnique).not.toHaveBeenCalled();
  });

  it('applies on every platform: no X-Platform header does not avoid it', async () => {
    const { app } = createApp();
    for (const platform of [undefined, 'android', 'ios', 'web']) {
      const req = request(app).post('/api/v1/auth/login').send({ mobile: '+919000200011', password: PASSWORD, rememberMe: false });
      const res = await (platform ? req.set('X-Platform', platform) : req);
      expect(res.status, platform ?? 'no header').toBe(403);
      expect(res.body.error.code).toBe('LOCATION_REQUIRED');
    }
  });

  it('does not touch nurses, doctors, families or admins', async () => {
    for (const r of ['nurse', 'doctor', 'family', 'admin', 'super_admin']) {
      role = r;
      const out = await login();
      expect(out.body.token, r).toBeTruthy();
      expect(out.body.user.loginLocation, r).toBeUndefined();
    }
    expect(fakeDb.caretakerLoginLocation.findUnique).not.toHaveBeenCalled();
    expect(checks).toHaveLength(0);
  });

  it('"send your location" and "lock" steps do not use up the 5 sign-ins per minute; wrong passwords do', async () => {
    const sameIp = meta({ ip: '10.200.0.1' });
    place = null;
    for (let i = 0; i < 8; i++) expect((await rejection(login(undefined, undefined, sameIp))).code).toBe('LOCATION_REQUIRED');
    for (let i = 0; i < 8; i++) expect((await rejection(login(at(0), undefined, sameIp))).code).toBe('LOCATION_NOT_LOCKED');
    await authLimits.loginPerIp.reset('10.200.0.1');

    fakeDb.user.update.mockResolvedValue({ loginAttempts: 1 });
    const other = meta({ ip: '10.200.0.2' });
    const codes: string[] = [];
    for (let i = 0; i < 6; i++) codes.push((await rejection(authService.login({ mobile: '+919000200011', password: 'Wrong@2027', rememberMe: false }, other))).code);
    expect(codes.slice(0, 5).every((c) => c === 'INVALID_CREDENTIALS')).toBe(true);
    expect(codes[5]).toBe('RATE_LIMITED');
  });
});

describe('the daily check at refresh', () => {
  beforeEach(lockHouse);
  const token = () => {
    const t = newRefreshToken(SESSION);
    session.refreshTokenHash = t.hash;
    return t.token;
  };

  it('a next-day refresh without a location is refused without rotating; the same token then works at the house', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-03T04:00:00Z')); // 09:30 in India, 3 Jan
    session.locationCheckedOn = day('2027-01-02');
    const rt = token();

    const err = await rejection(authService.refresh(rt, meta()));
    expect(err.code).toBe('LOCATION_REQUIRED');
    expect(fakeDb.session.updateMany).not.toHaveBeenCalled(); // not rotated, not revoked
    expect((await rejection(authService.refresh(rt, meta(), { location: at(400) }))).code).toBe('LOCATION_OUTSIDE');
    expect(fakeDb.session.updateMany).not.toHaveBeenCalled();

    const out = await authService.refresh(rt, meta(), { location: at(20) });
    expect(out.body.token).toBeTruthy();
    const rotate = fakeDb.session.updateMany.mock.calls[0]![0] as unknown as { data: { locationCheckedOn: Date } };
    expect(rotate.data.locationCheckedOn).toEqual(day('2027-01-03'));
    expect(out.body.user.loginLocation?.checkedOn).toBe('2027-01-03');
    expect(checks.map((c) => [c.kind, c.result])).toEqual([['daily', 'outside'], ['daily', 'passed']]);
  });

  it('sessions from before this change (no check date) go through it too', async () => {
    session.locationCheckedOn = null;
    expect((await rejection(authService.refresh(token(), meta()))).code).toBe('LOCATION_REQUIRED');
  });

  it('the day changes at midnight in India, not in UTC', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    session.locationCheckedOn = day('2027-01-02');
    vi.setSystemTime(new Date('2027-01-02T18:29:00Z')); // 23:59 IST on 2 Jan
    await authService.refresh(token(), meta());
    vi.setSystemTime(new Date('2027-01-02T18:31:00Z')); // 00:01 IST on 3 Jan, still 2 Jan in UTC
    expect((await rejection(authService.refresh(token(), meta()))).code).toBe('LOCATION_REQUIRED');
  });

  it('over HTTP a refused check keeps the web refresh cookie', async () => {
    session.locationCheckedOn = null;
    const res = await request(createApp().app).post('/api/v1/auth/refresh-token').set('Cookie', `fc_rt=${token()}`).send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('LOCATION_REQUIRED');
    expect(String(res.headers['set-cookie'] ?? '')).not.toContain('fc_rt=;');
  });

  it('live sockets without today\'s check close when the access token expires; checked ones at midnight', async () => {
    const now = new Date('2027-01-03T04:00:00Z');
    const exp = now.getTime() + 15 * 60_000;
    const auth = { userId: CARETAKER, role: 'caretaker' as const, sessionId: SESSION };
    session.locationCheckedOn = day('2027-01-02');
    expect(await caretakerSocketCloseAt(auth, exp, now)).toBe(exp);
    session.locationCheckedOn = day('2027-01-03');
    const closeAt = (await caretakerSocketCloseAt(auth, exp, now))!;
    expect(closeAt).toBeGreaterThanOrEqual(Date.parse('2027-01-03T18:30:00Z'));
    expect(closeAt).toBeLessThan(Date.parse('2027-01-03T18:31:00Z'));
    expect(await caretakerSocketCloseAt({ ...auth, role: 'nurse' }, exp, now)).toBeNull();
  });
});

describe('admin: reset, one-day exception, switch', () => {
  const adminAuth = { userId: ADMIN, role: 'admin' as const, sessionId: SESSION };

  it('reset clears the place and ends the sessions, audited with the reason and no coordinates', async () => {
    lockHouse();
    fakeDb.session.findMany.mockResolvedValue([{ id: SESSION }]);
    const out = await loginLocationService.reset(adminAuth, CARETAKER, 'Moved to a new patient', meta());
    expect(out.place).toBeNull();
    expect(fakeDb.session.updateMany).toHaveBeenCalled(); // sessions revoked
    const audit = fakeDb.auditLog.create.mock.calls[0]![0] as unknown as { data: { changes: unknown } };
    expect(audit.data.changes).toMatchObject({ reason: 'Moved to a new patient', loginLocation: { from: 'locked', to: 'not_locked' }, sessionsEnded: 1 });
    expect(JSON.stringify(audit.data.changes)).not.toMatch(/12\.97|77\.59/);
    expect((await rejection(login(at(500)))).code).toBe('LOCATION_NOT_LOCKED'); // locks again at the next sign-in
  });

  it('"allow from anywhere today" skips the checks until midnight in India, keeping a sent location', async () => {
    lockHouse();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-03T10:00:00Z')); // 15:30 IST
    const out = await loginLocationService.allowToday(adminAuth, CARETAKER, 'Hospital visit with patient', meta());
    expect(out.allowedUntil).toBe('2027-01-03T18:30:00.000Z');
    expect(nextIndiaMidnight(new Date('2027-01-03T10:00:00Z')).toISOString()).toBe('2027-01-03T18:30:00.000Z');

    await login(); // no location at all
    await login(at(3000));
    expect(checks.map((c) => [c.result, c.distanceM])).toEqual([['allowed_by_admin', null], ['allowed_by_admin', 3000]]);
    const audit = fakeDb.auditLog.create.mock.calls[0]![0] as unknown as { data: { changes: Record<string, unknown> } };
    expect(audit.data.changes.reason).toBe('Hospital visit with patient');

    vi.setSystemTime(new Date('2027-01-03T18:31:00Z')); // the next day in India
    expect((await rejection(login())).code).toBe('LOCATION_REQUIRED');
  });

  it('switched off: caretakers sign in and refresh as before', async () => {
    useSettings({ loginLocationEnabled: false, loginRadiusMeters: 100 });
    const out = await login();
    expect(out.body.user.loginLocation).toMatchObject({ required: false, checkedOn: null });
    const t = newRefreshToken(SESSION);
    session.refreshTokenHash = t.hash;
    await authService.refresh(t.token, meta());
    expect(checks).toHaveLength(0);
  });

  it('uses the radius from settings', async () => {
    lockHouse();
    useSettings({ loginLocationEnabled: true, loginRadiusMeters: 300 });
    await login(at(250));
    expect((await rejection(login(at(320)))).details).toEqual({ distanceMeters: 320, radiusMeters: 300 });
  });

  it('only admins read locations; a non-caretaker id is a 404', async () => {
    lockHouse();
    fakeDb.patientAssignment.findMany.mockResolvedValue([{ patient: { id: PATIENT, name: 'Lakshmi', latitude: dec(north(600).lat), longitude: dec(HOUSE.lng) } }]);
    const { app } = createApp();
    const as = async (r: 'admin' | 'caretaker' | 'family' | 'nurse' | 'doctor') => `Bearer ${await signAccessToken({ userId: ADMIN, role: r, sessionId: '66666666-6666-4666-8666-666666666666' })}`;
    const url = `/api/v1/caretakers/${CARETAKER}/login-location`;

    const ok = await request(app).get(url).set('Authorization', await as('admin'));
    expect(ok.status).toBe(200);
    expect(ok.body.data.place).toMatchObject({ lat: HOUSE.lat, lng: HOUSE.lng });
    expect(ok.body.data.patients).toEqual([{ _id: PATIENT, name: 'Lakshmi', lat: north(600).lat, lng: HOUSE.lng, distanceMeters: 600 }]);
    expect(ok.body.data.farFromAllPatients).toBe(true);
    for (const r of ['caretaker', 'family', 'nurse', 'doctor'] as const) expect((await request(app).get(url).set('Authorization', await as(r))).status, r).toBe(403);
    expect((await request(app).get(`/api/v1/caretakers/${NURSE}/login-location`).set('Authorization', await as('admin'))).status).toBe(404);
    expect((await request(app).get('/api/v1/caretakers/not-a-uuid/login-location').set('Authorization', await as('admin'))).status).toBe(404);
    const reset = await request(app).post(`${url}/reset`).set('Authorization', await as('admin')).send({ reason: '' });
    expect(reset.status).toBe(400);
    expect(reset.body.error.fieldErrors).toEqual({ reason: 'loginLocation.reason' });
  });

  it('the daily cleanup deletes checks older than 90 days', async () => {
    fakeDb.loginLocationCheck.deleteMany.mockResolvedValue({ count: 4 });
    const now = new Date('2027-04-02T00:00:00Z');
    expect(await loginLocationService.cleanup(now)).toBe(4);
    const where = (fakeDb.loginLocationCheck.deleteMany.mock.calls[0]![0] as unknown as { where: { checkedAt: { lt: Date } } }).where;
    expect(where.checkedAt.lt.toISOString()).toBe('2027-01-02T00:00:00.000Z');
  });
});

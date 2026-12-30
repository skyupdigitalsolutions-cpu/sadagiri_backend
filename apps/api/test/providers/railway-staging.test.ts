import { createHash, createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

/* ---------- ioredis: record the options every connection is created with ---------- */
const redisOptions = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('ioredis', () => ({
  Redis: class {
    status = 'wait';
    constructor(_url: string, opts: Record<string, unknown>) {
      redisOptions.push(opts);
    }
    on() {
      return this;
    }
    quit() {
      return Promise.resolve('OK');
    }
  },
}));

const { parseEnv, env } = await import('../../src/config/env');
const { clientIpFromHeader } = await import('../../src/common/middleware/client-ip');
const redis = await import('../../src/config/redis');
const { scramVerifier, alterRoleSql, checkAppPassword, appUrlWarning } = await import('../../src/tools/set-app-role-password');
const { checkStagingInput, seedStaging, SAMPLE_USERS } = await import('../../prisma/seed/seed-staging');
const { verifyPassword } = await import('../../src/modules/auth/password');
const { fakeDb, resetFakeDb } = await import('../helpers/fake-db');

const base = { ...process.env } as Record<string, string | undefined>;
const issues = (over: Record<string, string>) => {
  const r = parseEnv({ ...base, ...over });
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
};
/** Everything a real production deployment needs, except the SMS and push providers. */
const PROD = {
  NODE_ENV: 'production',
  STORAGE_DRIVER: 's3',
  S3_BUCKET: 'b',
  S3_ACCESS_KEY_ID: 'k',
  S3_SECRET_ACCESS_KEY: 's',
  REDIS_URL: 'redis://redis.railway.internal:6379',
  CORS_ORIGINS: 'https://admin.example.pages.dev',
  PUBLIC_BASE_URL: 'https://api.example.up.railway.app',
  SMS_PROVIDER: 'console',
  PUSH_PROVIDER: 'console',
};

describe('APP_ENV=staging (test deployment)', () => {
  it('is never the default: production still refuses console SMS and push', () => {
    const prod = issues(PROD);
    expect(prod.some((i) => i.startsWith('SMS_PROVIDER'))).toBe(true);
    expect(prod.some((i) => i.startsWith('PUSH_PROVIDER'))).toBe(true);
    expect(issues({ ...PROD, APP_ENV: 'production' }).some((i) => i.startsWith('SMS_PROVIDER'))).toBe(true);
  });

  it('allows SMS and push on the server log, and nothing else', () => {
    expect(issues({ ...PROD, APP_ENV: 'staging' })).toEqual([]);
    // Every other production rule still applies.
    const loose = issues({ ...PROD, APP_ENV: 'staging', STORAGE_DRIVER: 'local', REDIS_URL: '', CORS_ORIGINS: 'http://admin.example.com', PUBLIC_BASE_URL: 'http://api.example.com' });
    expect(loose.map((i) => i.split(':')[0])).toEqual(expect.arrayContaining(['STORAGE_DRIVER', 'REDIS_URL', 'CORS_ORIGINS', 'PUBLIC_BASE_URL']));
    expect(issues({ ...PROD, APP_ENV: 'staging', JWT_ACCESS_SECRET: 'short' }).some((i) => i.startsWith('JWT_ACCESS_SECRET'))).toBe(true);
  });

  it('only with NODE_ENV=production; an unknown value is refused', () => {
    expect(issues({ APP_ENV: 'staging' }).some((i) => i.startsWith('APP_ENV'))).toBe(true);
    expect(issues({ ...PROD, APP_ENV: 'test' }).some((i) => i.startsWith('APP_ENV'))).toBe(true);
  });

  it('CLIENT_IP_HEADER: a lower-case header name, never together with TRUST_PROXY', () => {
    expect(issues({ CLIENT_IP_HEADER: 'x-real-ip' })).toEqual([]);
    expect(issues({ CLIENT_IP_HEADER: 'X-Real-IP' }).some((i) => i.startsWith('CLIENT_IP_HEADER'))).toBe(true);
    expect(issues({ CLIENT_IP_HEADER: 'x-real-ip', TRUST_PROXY: '1' }).some((i) => i.startsWith('CLIENT_IP_HEADER'))).toBe(true);
  });
});

describe('client IP from the edge proxy header', () => {
  const app = express();
  app.use(clientIpFromHeader('x-real-ip'));
  app.get('/ip', (req, res) => {
    res.json({ ip: req.ip });
  });

  it('uses the header the edge sets', async () => {
    const res = await request(app).get('/ip').set('X-Real-IP', '203.0.113.9');
    expect(res.body.ip).toBe('203.0.113.9');
    expect((await request(app).get('/ip').set('X-Real-IP', '2001:db8::7')).body.ip).toBe('2001:db8::7');
  });

  it('ignores X-Forwarded-For (trust proxy stays off), and anything that is not one IP address', async () => {
    const spoof = await request(app).get('/ip').set('X-Forwarded-For', '198.51.100.1');
    expect(spoof.body.ip).not.toBe('198.51.100.1');
    for (const bad of ['203.0.113.9, 198.51.100.1', 'unknown', '']) {
      const res = await request(app).get('/ip').set('X-Real-IP', bad);
      expect(res.body.ip, bad).toMatch(/127\.0\.0\.1|::1/); // the connection address
    }
  });
});

describe('Redis on a private network', () => {
  it('looks up IPv4 and IPv6 (family 0) for the app client, its duplicates and BullMQ connections', () => {
    const before = env.REDIS_URL;
    env.REDIS_URL = 'redis://redis.railway.internal:6379';
    try {
      redisOptions.length = 0;
      redis.getRedis();
      redis.newRedisConnection();
      expect(redisOptions).toHaveLength(2);
      for (const o of redisOptions) expect(o.family).toBe(0);
      expect(redisOptions[1]!.maxRetriesPerRequest).toBeNull();
    } finally {
      env.REDIS_URL = before;
      void redis.disconnectRedis();
    }
  });
});

describe('fc_app password from FC_APP_PASSWORD', () => {
  it('builds a SCRAM-SHA-256 verifier Postgres accepts (checked against the RFC 7677 exchange)', () => {
    // RFC 7677 §3: user "user", password "pencil".
    const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
    const verifier = scramVerifier('pencil', salt, 4096);
    const [, rest] = verifier.split('$4096:');
    const [saltB64, keys] = rest!.split('$');
    const [storedB64, serverB64] = keys!.split(':');
    expect(saltB64).toBe('W22ZaJ0SNY7soEsUEjb6gQ==');
    const authMessage =
      'n=user,r=rOprNGfwEbeRWgbNEkqO,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
    // Server signature from the RFC proves ServerKey…
    expect(createHmac('sha256', Buffer.from(serverB64!, 'base64')).update(authMessage).digest('base64')).toBe('6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
    // …and the client proof from the RFC verifies against StoredKey, as Postgres does at sign-in.
    const proof = Buffer.from('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=', 'base64');
    const clientSignature = createHmac('sha256', Buffer.from(storedB64!, 'base64')).update(authMessage).digest();
    const clientKey = Buffer.from(proof.map((b, i) => b ^ clientSignature[i]!));
    expect(createHash('sha256').update(clientKey).digest('base64')).toBe(storedB64);
  });

  it('sends only the verifier: the password never appears in the statement', () => {
    const password = 'Zx9_vq-2Lm8PpR4tYw7uKc3nHs6dJf1A';
    const sql = alterRoleSql(scramVerifier(password));
    expect(sql).toMatch(/^ALTER ROLE fc_app WITH LOGIN PASSWORD 'SCRAM-SHA-256\$4096:[^']+'$/);
    expect(sql).not.toContain(password);
    expect(() => alterRoleSql("x'; DROP TABLE users; --")).toThrow();
  });

  it('checks the variable without echoing it, and warns when the app would not connect as fc_app', () => {
    expect(checkAppPassword(undefined)).toEqual(['FC_APP_PASSWORD is not set']);
    expect(checkAppPassword('short')[0]).toMatch(/32–128/);
    expect(checkAppPassword('has a space and quote" in it, long enough to pass')[0]).not.toContain('quote');
    expect(checkAppPassword('A'.repeat(40))).toEqual([]);
    expect(appUrlWarning('postgresql://fc_app@postgres.railway.internal:5432/railway')).toBeNull();
    expect(appUrlWarning('postgresql://postgres@postgres.railway.internal:5432/railway')).toMatch(/"postgres", not fc_app/);
  });
});

describe('sample data for the test deployment', () => {
  const GOOD = { NODE_ENV: 'production', APP_ENV: 'staging', SAMPLE_PASSWORD: 'Tq8#nWv2!Lp5' };
  const db = fakeDb as unknown as Parameters<typeof seedStaging>[0];
  let next = 0;
  beforeEach(() => {
    resetFakeDb();
    next = 0;
    fakeDb.patient.count.mockResolvedValue(0);
    fakeDb.user.findMany.mockResolvedValue([]);
    fakeDb.user.create.mockImplementation(async () => ({ id: `u${++next}` }));
    fakeDb.patient.create.mockImplementation(async () => ({ id: `p${++next}` }));
    fakeDb.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(fakeDb));
  });

  it('refuses real production, and weak, published or demo passwords (without echoing them)', () => {
    expect(checkStagingInput(GOOD).problems).toEqual([]);
    expect(checkStagingInput({ ...GOOD, APP_ENV: undefined }).problems[0]).toMatch(/Refusing to load sample data in production/);
    expect(checkStagingInput({ SAMPLE_PASSWORD: GOOD.SAMPLE_PASSWORD }).problems).toEqual([]); // local development
    for (const pw of ['Admin@123', 'Family@123', 'Care@123']) expect(checkStagingInput({ ...GOOD, SAMPLE_PASSWORD: pw }).problems).toHaveLength(1);
    expect(checkStagingInput({ ...GOOD, SAMPLE_PASSWORD: 'Admin@123456' }).problems).toEqual([]);
    expect(checkStagingInput({ ...GOOD, SAMPLE_PASSWORD: undefined }).problems[0]).toMatch(/SAMPLE_PASSWORD must be/);
    expect(checkStagingInput({ ...GOOD, SAMPLE_PASSWORD: 'weakpassword' }).problems.join(' ')).not.toContain('weakpassword');
  });

  it('refuses a database that already has patients, or a taken sample mobile, before writing anything', async () => {
    fakeDb.patient.count.mockResolvedValue(2);
    await expect(seedStaging(db, { password: GOOD.SAMPLE_PASSWORD }, () => undefined)).rejects.toThrow(/already has 2 patient/);
    fakeDb.patient.count.mockResolvedValue(0);
    fakeDb.user.findMany.mockResolvedValue([{ mobile: '+919000200002' }]);
    await expect(seedStaging(db, { password: GOOD.SAMPLE_PASSWORD }, () => undefined)).rejects.toThrow(/\+919000200002/);
    expect(fakeDb.$transaction).not.toHaveBeenCalled();
    expect(fakeDb.user.create).not.toHaveBeenCalled();
  });

  it('creates every role, patients with care teams, family links, care plans and a week of visits, all marked demo', async () => {
    const lines: string[] = [];
    await seedStaging(db, { password: GOOD.SAMPLE_PASSWORD }, (l) => lines.push(l), new Date('2026-12-30T00:00:00Z'));
    expect(fakeDb.$transaction).toHaveBeenCalledTimes(1);

    const users = fakeDb.user.create.mock.calls.map(([a]) => (a as unknown as { data: Record<string, unknown> }).data);
    expect(users.map((u) => u.role)).toEqual(['super_admin', 'admin', 'caretaker', 'caretaker', 'nurse', 'doctor', 'family', 'family']);
    for (const u of users) {
      expect(u).toMatchObject({ accountStatus: 'active', isDemo: true });
      expect(await verifyPassword(u.passwordHash as string, GOOD.SAMPLE_PASSWORD)).toBe(true);
      expect(u).not.toHaveProperty('governmentIdEncrypted'); // no ID numbers, real or fake
    }
    expect(new Set(users.map((u) => u.passwordHash)).size).toBe(users.length); // a salt per account

    expect(fakeDb.patient.create).toHaveBeenCalledTimes(3);
    for (const [a] of fakeDb.patient.create.mock.calls) expect((a as unknown as { data: { isDemo: boolean; name: string } }).data).toMatchObject({ isDemo: true, name: expect.stringMatching(/^Sample Patient/) });
    expect(fakeDb.patientAssignment.create).toHaveBeenCalledTimes(8);
    expect(fakeDb.familyLink.create).toHaveBeenCalledTimes(2);
    expect(fakeDb.carePlan.create).toHaveBeenCalledTimes(3);

    const visits = fakeDb.visit.create.mock.calls.map(([a]) => (a as unknown as { data: { caretakerId: string; date: Date; startTime: Date; endTime: Date } }).data);
    expect(visits.length).toBeGreaterThan(20);
    expect(Math.min(...visits.map((v) => v.date.getTime()))).toBe(Date.parse('2026-12-30T00:00:00Z')); // from today, never in the past
    // No staff member has overlapping visits (the database's exclusion constraint would refuse them).
    const key = (v: (typeof visits)[number]) => `${v.caretakerId}|${v.date.toISOString()}`;
    for (const [i, a] of visits.entries()) {
      for (const b of visits.slice(i + 1)) if (key(a) === key(b)) expect(a.endTime <= b.startTime || b.endTime <= a.startTime).toBe(true);
    }
    expect(lines.join('\n')).not.toContain(GOOD.SAMPLE_PASSWORD);
    expect(lines.filter((l) => l.includes('+9190002000'))).toHaveLength(SAMPLE_USERS.length);
  });
});

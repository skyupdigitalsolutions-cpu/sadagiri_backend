import { beforeEach, describe, expect, it } from 'vitest';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import type { StoredResponse } from '../src/common/middleware/idempotency';

const { idempotency, idempotencyStore, IDEMPOTENCY_TTL_MS, REPLAY_HEADER } = await import('../src/common/middleware/idempotency');
const { errorHandler } = await import('../src/common/middleware/error-handler');
const { AppError } = await import('../src/common/errors');
const { ENDPOINTS } = await import('@fc/contracts/endpoints');
const { createApp, API_PREFIX } = await import('../src/app');

/* In-memory stand-in for the idempotency_keys table. */
const rows = new Map<string, StoredResponse>();
idempotencyStore.find = async (key) => rows.get(key) ?? null;
idempotencyStore.save = async (row) => void rows.set(row.key, { ...row, createdAt: new Date() });
idempotencyStore.removeExpired = async (key, before) => {
  const row = rows.get(key);
  if (row && row.createdAt < before) rows.delete(key);
};

/** The stored response is written after the response finishes; wait for it. */
async function stored(key: string): Promise<void> {
  for (let i = 0; i < 50 && !rows.has(key); i++) await new Promise((r) => setTimeout(r, 5));
}

let runs = 0;
let behaviour: 'ok' | 'fail' | 'slow' | 'conflict' = 'ok';
let release: () => void = () => undefined;

function testApp(userId?: string) {
  const app = express();
  app.use(express.json());
  const fakeAuth: RequestHandler = (req, _res, next) => {
    const as = req.get('x-test-user') ?? userId;
    if (as) req.auth = { userId: as, role: 'admin', sessionId: 's1' };
    next();
  };
  app.post('/things', fakeAuth, idempotency, async (req, res) => {
    runs += 1;
    if (behaviour === 'fail') throw new Error('boom');
    if (behaviour === 'conflict') throw new AppError('DUPLICATE_MOBILE', 'taken', { fieldErrors: { mobile: 'register.mobileTaken' } });
    if (behaviour === 'slow') await new Promise<void>((r) => (release = r));
    res.status(201).json({ success: true, data: { run: runs, echo: req.body } });
  });
  app.use(errorHandler);
  return app;
}

beforeEach(() => {
  rows.clear();
  runs = 0;
  behaviour = 'ok';
});

describe('Idempotency-Key', () => {
  const app = testApp('user-1');

  it('without the header, every request runs', async () => {
    await request(app).post('/things').send({ a: 1 });
    await request(app).post('/things').send({ a: 1 });
    expect(runs).toBe(2);
  });

  it('replays the first response for the same key, request and caller, without running again', async () => {
    const first = await request(app).post('/things').set('Idempotency-Key', 'key-0001-abc').send({ a: 1, b: [1, 2] });
    await stored('key-0001-abc');
    // Same body with keys in another order is the same request.
    const second = await request(app).post('/things').set('Idempotency-Key', 'key-0001-abc').send({ b: [1, 2], a: 1 });
    expect(runs).toBe(1);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers[REPLAY_HEADER.toLowerCase()]).toBe('true');
    expect(first.headers[REPLAY_HEADER.toLowerCase()]).toBeUndefined();
  });

  it('refuses the same key for a different body', async () => {
    await request(app).post('/things').set('Idempotency-Key', 'key-0002-abc').send({ a: 1 });
    await stored('key-0002-abc');
    const res = await request(app).post('/things').set('Idempotency-Key', 'key-0002-abc').send({ a: 2 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect(runs).toBe(1);
  });

  it("refuses another caller's key", async () => {
    await request(app).post('/things').set('Idempotency-Key', 'key-0003-abc').send({ a: 1 });
    await stored('key-0003-abc');
    const res = await request(app).post('/things').set('Idempotency-Key', 'key-0003-abc').set('x-test-user', 'user-2').send({ a: 1 });
    expect(res.status).toBe(409);
    expect(runs).toBe(1);
  });

  it('answers 409 (in progress) while the first request with the key is still running', async () => {
    behaviour = 'slow';
    const first = request(app).post('/things').set('Idempotency-Key', 'key-0004-abc').send({ a: 1 }).then((r) => r);
    for (let i = 0; i < 50 && runs === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const second = await request(app).post('/things').set('Idempotency-Key', 'key-0004-abc').send({ a: 1 });
    expect(second.status).toBe(409);
    expect(second.body.error.details).toEqual({ inProgress: true });
    release();
    expect((await first).status).toBe(201);
    expect(runs).toBe(1);
  });

  it('does not store server errors: a retry runs again', async () => {
    behaviour = 'fail';
    const failed = await request(app).post('/things').set('Idempotency-Key', 'key-0005-abc').send({ a: 1 });
    expect(failed.status).toBe(500);
    behaviour = 'ok';
    const retry = await request(app).post('/things').set('Idempotency-Key', 'key-0005-abc').send({ a: 1 });
    expect(retry.status).toBe(201);
    expect(runs).toBe(2);
  });

  it('stores deterministic client errors (e.g. a duplicate) and replays them', async () => {
    behaviour = 'conflict';
    const first = await request(app).post('/things').set('Idempotency-Key', 'key-0006-abc').send({ a: 1 });
    await stored('key-0006-abc');
    behaviour = 'ok';
    const second = await request(app).post('/things').set('Idempotency-Key', 'key-0006-abc').send({ a: 1 });
    expect(first.status).toBe(409);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('DUPLICATE_MOBILE');
    expect(runs).toBe(1);
  });

  it('forgets a key after 24 hours', async () => {
    rows.set('key-0007-abc', {
      key: 'key-0007-abc',
      userId: 'user-1',
      method: 'POST',
      path: '/things',
      requestHash: 'stale',
      statusCode: 201,
      responseBody: { old: true },
      createdAt: new Date(Date.now() - IDEMPOTENCY_TTL_MS - 1000),
    });
    const res = await request(app).post('/things').set('Idempotency-Key', 'key-0007-abc').send({ a: 1 });
    expect(res.status).toBe(201);
    expect(runs).toBe(1);
  });

  it('rejects a malformed key', async () => {
    const res = await request(app).post('/things').set('Idempotency-Key', 'bad key!').send({});
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(runs).toBe(0);
  });
});

describe('applied by ContractRouter to every endpoint marked idempotent', () => {
  const { app, endpoints } = createApp();
  const idempotent = endpoints.filter((e) => ENDPOINTS.find((x) => x.method === e.method && x.path === e.path)?.idempotent);
  const publicOnes = idempotent.filter((e) => ENDPOINTS.find((x) => x.method === e.method && x.path === e.path)?.access.includes('public'));

  it('mounts the registration endpoints with it', () => {
    expect(publicOnes.map((e) => `${e.method} ${e.path}`)).toEqual(expect.arrayContaining(['POST /auth/register', 'POST /auth/register/staff']));
  });

  it.each(publicOnes.map((e) => [`${e.method} ${e.path}`, e] as const))('%s checks the Idempotency-Key header before the handler', async (_l, e) => {
    const res = await request(app).post(API_PREFIX + e.path).set('Idempotency-Key', '!!').send({});
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Idempotency-Key/);
  });

  it('is not applied to endpoints without the flag', () => {
    expect(idempotent.some((e) => e.path === '/auth/login')).toBe(false);
  });
});

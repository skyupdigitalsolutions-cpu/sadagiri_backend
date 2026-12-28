import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});
const { fakeDb, resetFakeDb } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const lifecycle = await import('../src/common/lifecycle');
const { app } = createApp();

beforeEach(() => resetFakeDb());

describe('GET /health (container health check, load balancer)', () => {
  it('200 when the database answers', async () => {
    fakeDb.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', db: 'up', redis: 'not_configured' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('503 when the database is down', async () => {
    fakeDb.$queryRaw.mockRejectedValue(new Error('connection refused'));
    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'degraded', db: 'down' });
  });

  it('503 while shutting down, without touching the database', async () => {
    vi.spyOn(lifecycle, 'isShuttingDown').mockReturnValue(true);
    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'shutting_down' });
    expect(fakeDb.$queryRaw).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

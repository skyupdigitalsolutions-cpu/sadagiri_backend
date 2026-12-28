import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { ENDPOINTS } from '@fc/contracts/endpoints';
import { createApp, API_PREFIX } from '../src/app';
import { ROUTE_NOT_FOUND } from '../src/common/middleware/error-handler';
import { ContractRouter } from '../src/common/contract-router';

/**
 * The backend implements exactly packages/contracts/src/endpoints.ts.
 * - Every mounted route is in the registry (ContractRouter refuses anything else at startup).
 * - Every mounted route really answers through the app (not the unmatched-route 404).
 * - Every registry entry is mounted: an endpoint added to the contract without a route fails this test
 *   (always on; there is no opt-out flag).
 */
const { app, endpoints } = createApp();
const key = (m: string, p: string) => `${m} ${p}`;
const mounted = new Set(endpoints.map((e) => key(e.method, e.path)));
const missing = ENDPOINTS.filter((e) => !mounted.has(key(e.method, e.path)));

/** Fill path params with a well-formed UUID / token. */
const concrete = (path: string) => path.replace(/:(\w+)/g, (_m, name: string) => (name === 'token' ? 'device-token' : '00000000-0000-4000-8000-000000000000'));

function call(method: string, path: string) {
  const url = API_PREFIX + concrete(path);
  const agent = request(app);
  switch (method) {
    case 'GET': return agent.get(url);
    case 'POST': return agent.post(url).send({});
    case 'PUT': return agent.put(url).send({});
    case 'PATCH': return agent.patch(url).send({});
    case 'DELETE': return agent.delete(url);
    default: throw new Error(method);
  }
}

describe('contract endpoints', () => {
  it('mounts nothing that is not in the contract', () => {
    const contract = new Set(ENDPOINTS.map((e) => key(e.method, e.path)));
    expect([...mounted].filter((k) => !contract.has(k))).toEqual([]);
  });

  it('refuses to mount a route outside the contract', () => {
    expect(() => new ContractRouter().get('/not-in-contract', (_req, res) => void res.end())).toThrow(/not in packages\/contracts/);
  });

  it('answers 404 ROUTE_NOT_FOUND for an unknown path under /api/v1', async () => {
    const res = await request(app).get(`${API_PREFIX}/definitely/not/a/route`);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND', message: ROUTE_NOT_FOUND } });
  });

  describe.each(endpoints.map((e) => [key(e.method, e.path), e] as const))('%s', (_label, e) => {
    const spec = ENDPOINTS.find((x) => x.method === e.method && x.path === e.path)!;
    it('is mounted and reachable', async () => {
      const res = await call(e.method, e.path);
      expect(res.body?.error?.message).not.toBe(ROUTE_NOT_FOUND);
      expect(res.headers['x-request-id']).toBeTruthy();
    });
    if (!spec.access.includes('public')) {
      it('requires a signed-in caller', async () => {
        const res = await call(e.method, e.path);
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('UNAUTHORIZED');
      });
    }
  });

  it('mounts every endpoint in the contract', () => {
    expect(missing.map((e) => key(e.method, e.path))).toEqual([]);
    expect(endpoints).toHaveLength(ENDPOINTS.length);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const findMany = vi.hoisted(() => vi.fn());
vi.mock('../src/config/database', () => ({ getDb: () => ({ patient: { findMany } }) }));

const { ageOn } = await import('../src/common/utils/ist');
const { createApp } = await import('../src/app');
const { app } = createApp();

beforeEach(() => vi.clearAllMocks());

describe('GET /patients/search (public, for family access requests)', () => {
  it('returns minimal fields for active patients, at most 5', async () => {
    findMany.mockResolvedValue([{ id: 'p-1', name: 'Lakshmi Devi', dateOfBirth: new Date('1948-03-14'), _count: { familyLinks: 1 } }]);
    const res = await request(app).get('/api/v1/patients/search').query({ q: 'laks', limit: 50 });
    expect(res.status).toBe(400); // limit is capped at 5 by validation
    const ok = await request(app).get('/api/v1/patients/search').query({ q: 'laks', limit: 5 });
    expect(ok.body).toEqual({ success: true, data: [{ _id: 'p-1', name: 'Lakshmi Devi', age: expect.any(Number), hasLinkedFamily: true }] });
    const where = findMany.mock.calls[0]![0];
    expect(where).toMatchObject({ where: { status: 'active', name: { contains: 'laks', mode: 'insensitive' } }, take: 5 });
    // No codes, addresses, contacts or medical details are selected.
    expect(Object.keys(where.select)).toEqual(['id', 'name', 'dateOfBirth', '_count']);
  });

  it('does not search for fewer than 2 characters', async () => {
    const res = await request(app).get('/api/v1/patients/search').query({ q: 'l' });
    expect(res.body).toEqual({ success: true, data: [] });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('treats % and _ literally', async () => {
    findMany.mockResolvedValue([]);
    await request(app).get('/api/v1/patients/search').query({ q: '%_a' });
    expect(findMany.mock.calls[0]![0].where.name.contains).toBe('\\%\\_a');
  });

  it('computes age in whole years', () => {
    expect(ageOn(new Date('1948-03-14'), new Date('2026-03-13'))).toBe(77);
    expect(ageOn(new Date('1948-03-14'), new Date('2026-03-14'))).toBe(78);
  });
});

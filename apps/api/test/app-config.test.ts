import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

/* ---------- Mocks: the settings table ---------- */
const findMany = vi.hoisted(() => vi.fn());
vi.mock('../src/config/database', () => ({ getDb: () => ({ setting: { findMany } }) }));

const { settingsService, SYSTEM_DEFAULTS } = await import('../src/modules/settings/settings.service');
const { isBelow } = await import('../src/modules/app-config/app-version');
const { createApp } = await import('../src/app');
const { app } = createApp();

beforeEach(() => {
  vi.clearAllMocks();
  settingsService.invalidate();
});

describe('GET /app/config', () => {
  it('serves the "app" settings row with the check-in radius from "system"', async () => {
    findMany.mockResolvedValue([
      { key: 'app', value: { minVersion: '1.2.0', latestVersion: '1.4.0', checkIn: { gpsEnabled: false }, contacts: { adminDesk: '+918000000001', helpline: '+918000000002', emergency: '108' } } },
      { key: 'system', value: { ...SYSTEM_DEFAULTS, checkInRadiusMeters: 300 } },
    ]);
    const res = await request(app).get('/api/v1/app/config');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: {
        minVersion: '1.2.0',
        latestVersion: '1.4.0',
        checkIn: { gpsEnabled: false, radiusMeters: 300 },
        contacts: { adminDesk: '+918000000001', helpline: '+918000000002', emergency: '108' },
      },
    });
  });

  it('falls back to defaults for missing rows or fields, and for malformed rows', async () => {
    findMany.mockResolvedValue([{ key: 'app', value: { minVersion: '2.0.0' } }]);
    const partial = await settingsService.appConfig();
    expect(partial).toMatchObject({ minVersion: '2.0.0', latestVersion: '1.0.0', checkIn: { gpsEnabled: true, radiusMeters: SYSTEM_DEFAULTS.checkInRadiusMeters } });

    settingsService.invalidate();
    findMany.mockResolvedValue([{ key: 'app', value: { minVersion: 'not-a-version' } }]);
    expect((await settingsService.appConfig()).minVersion).toBe('1.0.0');
  });

  it('caches the settings for a short time', async () => {
    findMany.mockResolvedValue([]);
    await settingsService.appConfig();
    await settingsService.system();
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});

describe('X-App-Version gate', () => {
  it('compares x.y.z versions numerically', () => {
    expect(isBelow('1.9.9', '1.10.0')).toBe(true);
    expect(isBelow('1.10.0', '1.9.9')).toBe(false);
    expect(isBelow('1.0.0', '1.0.0')).toBe(false);
    expect(isBelow('garbage', '1.0.0')).toBe(false);
  });

  it('426 APP_UPDATE_REQUIRED below minVersion; /app/config and web callers are never blocked', async () => {
    findMany.mockResolvedValue([{ key: 'app', value: { minVersion: '1.5.0' } }]);
    const old = await request(app).post('/api/v1/auth/login').set('X-App-Version', '1.4.9').send({});
    expect(old.status).toBe(426);
    expect(old.body.error).toMatchObject({ code: 'APP_UPDATE_REQUIRED', details: { minVersion: '1.5.0' } });

    expect((await request(app).get('/api/v1/app/config').set('X-App-Version', '1.0.0')).status).toBe(200);
    expect((await request(app).post('/api/v1/auth/login').set('X-App-Version', '1.5.0').send({})).status).toBe(400); // passes the gate
    expect((await request(app).post('/api/v1/auth/login').send({})).status).toBe(400); // web: no header
  });

  it('never blocks when settings cannot be read', async () => {
    findMany.mockRejectedValue(new Error('db down'));
    expect((await request(app).post('/api/v1/auth/login').set('X-App-Version', '0.0.1').send({})).status).toBe(400);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';
import { ADMIN, D, FAMILY, PATIENT, STAFF, T, api } from './helpers/care-update-fixtures';

vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});

const { fakeDb, resetFakeDb } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { kv } = await import('../src/infra/kv');
const { settingsService, SYSTEM_DEFAULTS } = await import('../src/modules/settings/settings.service');
const { csvCell } = await import('../src/modules/reports/reports.service');
const { redactSecrets, writeAudit, REDACTED } = await import('../src/common/audit');

const { app } = createApp();
const as = async (role: UserRole, userId: string) => `Bearer ${await signAccessToken({ userId, role, sessionId: '88888888-8888-4888-8888-888888888888' })}`;
const SUPER = '66666666-6666-4666-8666-000000000099';

let admin: string;
let superAdmin: string;
let staff: string;
let family: string;

// 2026-12-24 10:00 IST (Thursday; the IST week starts Monday 2026-12-21).
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T04:30:00Z') });
  admin = await as('admin', ADMIN);
  superAdmin = await as('super_admin', SUPER);
  staff = await as('caretaker', STAFF);
  family = await as('family', FAMILY);
});
afterAll(() => vi.useRealTimers());
beforeEach(async () => {
  resetFakeDb();
  settingsService.invalidate();
  for (const k of ['stats', 'visits:7', 'approvals:2', 'tasks', 'activity:3']) await kv().del(`fc:dash:${k}`);
});

/* ───────────── Dashboards ───────────── */

describe('admin dashboards', () => {
  it('stats: real counts, 7-day IST trends (oldest first), cached 60 s except my unread count', async () => {
    fakeDb.patient.count.mockImplementation(async (args: { where: { createdAt?: { lt?: Date; gte?: Date } } }) => (args.where.createdAt?.lt && !args.where.createdAt.gte ? 10 : args.where.createdAt ? 2 : 12));
    fakeDb.careUpdate.count.mockResolvedValue(3);
    fakeDb.careUpdate.findFirst.mockResolvedValue({ submittedAt: new Date('2026-12-24T02:30:00Z') });
    // 2026-12-23T20:00Z is 2026-12-24 01:30 IST → today's bucket, not yesterday's.
    fakeDb.patient.findMany.mockResolvedValue([{ createdAt: new Date('2026-12-23T20:00:00Z') }]);
    fakeDb.conversationParticipant.aggregate.mockResolvedValue({ _sum: { unreadCount: 4 } });

    const res = await request(app).get(api('/dashboard/stats')).set('Authorization', admin);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ totalPatients: 12, newPatientsThisMonth: 2, pendingApprovals: 3, oldestPendingApprovalMinutes: 120, unreadMessages: 4 });
    expect(res.body.data.trends.patients).toEqual([10, 10, 10, 10, 10, 10, 11]);
    for (const series of Object.values(res.body.data.trends as Record<string, number[]>)) expect(series).toHaveLength(7);
    expect(fakeDb.visit.count).toHaveBeenCalledWith({ where: { date: D('2026-12-24'), status: { not: 'cancelled' } } });
    expect(fakeDb.alert.count).toHaveBeenCalledWith({ where: { status: { in: ['open', 'assigned', 'in_progress'] } } });

    const calls = fakeDb.patient.count.mock.calls.length;
    fakeDb.conversationParticipant.aggregate.mockResolvedValue({ _sum: { unreadCount: 0 } });
    const again = await request(app).get(api('/dashboard/stats')).set('Authorization', admin);
    expect(again.body.data.totalPatients).toBe(12);
    expect(again.body.data.unreadMessages).toBe(0);
    expect(fakeDb.patient.count.mock.calls.length).toBe(calls);
  });

  it('visit-chart: one point per IST day, oldest first; scheduled excludes cancelled', async () => {
    fakeDb.visit.groupBy.mockResolvedValue([
      { date: D('2026-12-24'), status: 'completed', _count: { _all: 2 } },
      { date: D('2026-12-24'), status: 'scheduled', _count: { _all: 1 } },
      { date: D('2026-12-20'), status: 'missed', _count: { _all: 1 } },
    ]);
    const res = await request(app).get(api('/dashboard/visit-chart')).set('Authorization', admin);
    expect(res.body.data).toHaveLength(7);
    expect(res.body.data[0]).toEqual({ date: '2026-12-18', scheduled: 0, completed: 0 });
    expect(res.body.data[2]).toEqual({ date: '2026-12-20', scheduled: 1, completed: 0 });
    expect(res.body.data[6]).toEqual({ date: '2026-12-24', scheduled: 3, completed: 2 });
    expect(fakeDb.visit.groupBy.mock.calls[0]![0]).toMatchObject({ where: { date: { gte: D('2026-12-18'), lte: D('2026-12-24') }, status: { not: 'cancelled' } } });
  });

  it('approval-chart: decisions per IST week (Monday), pending by the week submitted', async () => {
    fakeDb.approvalRecord.findMany.mockResolvedValue([
      { decision: 'approved', decidedAt: new Date('2026-12-20T19:00:00Z') }, // Mon 21 Dec 00:30 IST
      { decision: 'rejected', decidedAt: new Date('2026-12-20T17:00:00Z') }, // Sun 20 Dec 22:30 IST
    ]);
    fakeDb.careUpdate.findMany.mockResolvedValue([{ submittedAt: new Date('2026-12-22T05:00:00Z') }]);
    const res = await request(app).get(api('/dashboard/approval-chart?weeks=2')).set('Authorization', admin);
    expect(res.body.data).toEqual([
      { week: '2026-12-14', approved: 0, rejected: 1, pending: 0 },
      { week: '2026-12-21', approved: 1, rejected: 0, pending: 1 },
    ]);
  });

  it("task-completion: today's care update tasks, done per category", async () => {
    fakeDb.careUpdateTask.count.mockImplementation(async (args: { where: { done?: boolean } }) => (args.where.done ? 7 : 10));
    fakeDb.careUpdateTask.groupBy.mockResolvedValue([
      { category: 'vitals', _count: { _all: 2 } },
      { category: 'medication', _count: { _all: 5 } },
    ]);
    const res = await request(app).get(api('/dashboard/task-completion')).set('Authorization', admin);
    expect(res.body.data).toEqual({ completed: 7, total: 10, byCategory: [{ category: 'medication', count: 5 }, { category: 'vitals', count: 2 }] });
    expect(fakeDb.careUpdateTask.count.mock.calls[0]![0]).toEqual({
      where: {
        careUpdate: {
          visitDate: D('2026-12-24'),
          // Visit reports, plus tasks sent on their own for visits with no live visit report yet (never twice, ADR 0017).
          OR: [{ kind: 'visit' }, { kind: 'task', status: { not: 'rejected' }, visit: { careUpdates: { none: { kind: 'visit', status: { not: 'rejected' } } } } }],
        },
      },
    });
  });

  it('recent-activity: from the domain tables, newest first, limited', async () => {
    const asha = { name: 'Asha Nair', role: 'caretaker' };
    const lakshmi = { name: 'Lakshmi Devi' };
    fakeDb.careUpdate.findMany.mockResolvedValue([{ id: 'c1', version: 1, submittedAt: new Date('2026-12-24T04:25:00Z'), caretaker: asha, patient: lakshmi }]);
    fakeDb.visit.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      'checkInAt' in args.where ? [{ id: 'v1', checkInAt: new Date('2026-12-24T03:30:00Z'), caretaker: asha, patient: lakshmi }] : [],
    );
    fakeDb.alert.findMany.mockResolvedValue([{ id: 'a1', title: 'Swollen ankle', createdAt: new Date('2026-12-24T04:00:00Z'), reportedBy: asha, patient: lakshmi }]);
    fakeDb.user.findMany.mockResolvedValue([{ id: 'u1', name: 'Priya Sharma', role: 'family', createdAt: new Date('2026-12-20T04:00:00Z') }]);
    const res = await request(app).get(api('/dashboard/recent-activity?limit=3')).set('Authorization', admin);
    expect(res.body.data.map((a: { type: string }) => a.type)).toEqual(['care_update_submitted', 'concern_reported', 'visit_checked_in']);
    expect(res.body.data[0]).toEqual({ id: 'cu-c1-1', type: 'care_update_submitted', actor: asha, patient: lakshmi, timestamp: '2026-12-24T04:25:00.000Z', description: 'Care update for Lakshmi Devi' });
  });

  it('admin only (403 for staff and family)', async () => {
    for (const path of ['/dashboard/stats', '/dashboard/visit-chart', '/dashboard/approval-chart', '/dashboard/task-completion', '/dashboard/recent-activity']) {
      expect((await request(app).get(api(path)).set('Authorization', staff)).status).toBe(403);
      expect((await request(app).get(api(path)).set('Authorization', family)).status).toBe(403);
    }
  });
});

/* ───────────── Admin reports and CSV ───────────── */

describe('admin reports', () => {
  function servePatientSummary() {
    fakeDb.patient.findMany.mockResolvedValue([{ id: PATIENT, name: 'Lakshmi Devi', carePlans: [{ name: 'Diabetes care' }] }]);
    fakeDb.visit.findMany.mockResolvedValue([
      { patientId: PATIENT, date: D('2026-12-22'), status: 'completed' },
      { patientId: PATIENT, date: D('2026-12-23'), status: 'missed' },
    ]);
    fakeDb.careUpdate.findMany.mockResolvedValue([{ patientId: PATIENT, tasks: [{ done: true }, { done: false }] }]);
  }

  it('GET /reports/patient-summary (admin-web’s hyphens) = patient_summary; approved updates only; columns as the mock', async () => {
    servePatientSummary();
    const res = await request(app).get(api('/reports/patient-summary?startDate=2026-12-01&endDate=2026-12-24')).set('Authorization', admin);
    expect(res.status).toBe(200);
    expect(res.body.data.type).toBe('patient_summary');
    expect(res.body.data.columns.map((c: { key: string }) => c.key)).toEqual(['patient', 'plan', 'visits', 'completed', 'missed', 'updates', 'taskRate']);
    expect(res.body.data.rows).toEqual([{ patient: 'Lakshmi Devi', plan: 'Diabetes care', visits: 2, completed: 1, missed: 1, updates: 1, taskRate: 50 }]);
    expect(res.body.data.chart).toEqual([{ label: '2026-12-21', a: 1, b: 2 }]);
    expect(fakeDb.careUpdate.findMany.mock.calls[0]![0]).toMatchObject({ where: { status: 'approved', visitDate: { gte: D('2026-12-01'), lte: D('2026-12-24') } } });
    expect((await request(app).get(api('/reports/patient_summary')).set('Authorization', admin)).status).toBe(200);
  });

  it('every REPORT_TYPE answers; an unknown type → 404; over 366 days → 400 INVALID_DATE_RANGE; admin only', async () => {
    for (const t of ['caretaker-activity', 'pending-approvals', 'doctor-visits', 'prescription-history', 'incidents', 'attendance']) {
      const res = await request(app).get(api(`/reports/${t}`)).set('Authorization', admin);
      expect([t, res.status]).toEqual([t, 200]);
      expect(res.body.data.type).toBe(t.replace(/-/g, '_'));
    }
    expect((await request(app).get(api('/reports/nope')).set('Authorization', admin)).status).toBe(404);
    const long = await request(app).get(api('/reports/incidents?startDate=2025-12-22&endDate=2026-12-23')).set('Authorization', admin);
    expect([long.status, long.body.error.code]).toEqual([400, 'INVALID_DATE_RANGE']);
    expect((await request(app).get(api('/reports/incidents?startDate=2025-12-23&endDate=2026-12-23')).set('Authorization', admin)).status).toBe(200); // exactly 366 days
    expect((await request(app).get(api('/reports/incidents')).set('Authorization', staff)).status).toBe(403);
    expect((await request(app).get(api('/reports/incidents')).set('Authorization', family)).status).toBe(403);
  });

  it('export: CSV with formula cells neutralised, and an audit row (export, report) per export', async () => {
    fakeDb.alert.findMany.mockResolvedValue([
      { createdAt: new Date('2026-12-23T05:00:00Z'), resolvedAt: null, severity: 'high', title: '=HYPERLINK("http://evil.example","x")', status: 'open', patient: { name: '+SUM(A1)' }, reportedBy: { name: '@Asha' } },
    ]);
    const res = await request(app).get(api('/reports/export?type=incidents&startDate=2026-12-01&endDate=2026-12-24&format=csv')).set('Authorization', admin);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toBe('attachment; filename="incidents_2026-12-01_2026-12-24.csv"');
    const [header, row] = res.text.replace(/^\uFEFF/, '').trim().split('\r\n');
    expect(header).toBe('"Reported","Patient","Severity","Concern","Reported by","Status","Resolved in (h)"');
    expect(row).toContain(`"'+SUM(A1)"`);
    expect(row).toContain(`"'=HYPERLINK(""http://evil.example"",""x"")"`);
    expect(row).toContain(`"'@Asha"`);
    expect(fakeDb.auditLog.create).toHaveBeenCalledTimes(1);
    expect(fakeDb.auditLog.create.mock.calls[0]![0]).toMatchObject({ data: { action: 'export', resource: 'report', resourceId: 'incidents', performedById: ADMIN, changes: { format: 'csv', type: 'incidents', role: 'admin' } } });

    fakeDb.auditLog.create.mockClear();
    expect((await request(app).get(api('/reports/export?type=incidents&startDate=2025-01-01&endDate=2026-12-24&format=csv')).set('Authorization', admin)).status).toBe(400);
    expect((await request(app).get(api('/reports/export?type=nope&format=csv')).set('Authorization', admin)).status).toBe(404);
    expect(fakeDb.auditLog.create).not.toHaveBeenCalled();
    expect((await request(app).get(api('/reports/export?type=incidents&format=csv')).set('Authorization', staff)).status).toBe(403);
  });

  it('csvCell: quotes every cell, doubles quotes, prefixes = + - @ tab CR with an apostrophe', () => {
    expect(csvCell('=1+1')).toBe(`"'=1+1"`);
    expect(csvCell('-2')).toBe(`"'-2"`);
    expect(csvCell('\t=x')).toBe(`"'\t=x"`);
    expect(csvCell('a"b')).toBe('"a""b"');
    expect(csvCell(null)).toBe('""');
    expect(csvCell(42)).toBe('"42"');
  });
});

/* ───────────── Settings ───────────── */

describe('settings (super_admin)', () => {
  const body = { ...SYSTEM_DEFAULTS, checkInRadiusMeters: 200 };

  it('PUT saves, audits before → after (changed fields only), and GET /app/config serves the new radius at once', async () => {
    let stored: Array<{ key: string; value: unknown }> = [];
    fakeDb.setting.findMany.mockImplementation(async () => stored);
    fakeDb.setting.upsert.mockImplementation(async (args: { create: { key: string; value: unknown } }) => {
      stored = [{ key: args.create.key, value: args.create.value }];
      return args.create;
    });
    const before = await request(app).get(api('/app/config'));
    expect(before.body.data.checkIn.radiusMeters).toBe(SYSTEM_DEFAULTS.checkInRadiusMeters);

    const res = await request(app).put(api('/settings/system')).set('Authorization', superAdmin).send(body);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(body);
    expect(fakeDb.auditLog.create.mock.calls[0]![0]).toMatchObject({
      data: { action: 'update', resource: 'settings', resourceId: 'system', performedById: SUPER, changes: { before: { checkInRadiusMeters: SYSTEM_DEFAULTS.checkInRadiusMeters }, after: { checkInRadiusMeters: 200 } } },
    });
    expect((await request(app).get(api('/app/config'))).body.data.checkIn.radiusMeters).toBe(200);
    expect((await request(app).get(api('/settings/system')).set('Authorization', superAdmin)).body.data.checkInRadiusMeters).toBe(200);
  });

  it('out of range, missing or unknown fields → 400 with settings.range; nothing saved', async () => {
    const low = await request(app).put(api('/settings/system')).set('Authorization', superAdmin).send({ ...body, checkInRadiusMeters: 5, approvalSlaHours: 49 });
    expect(low.status).toBe(400);
    expect(low.body.error.fieldErrors).toEqual({ checkInRadiusMeters: 'settings.range', approvalSlaHours: 'settings.range' });
    const { smsEnabled: _drop, ...missing } = body;
    expect((await request(app).put(api('/settings/system')).set('Authorization', superAdmin).send(missing)).status).toBe(400);
    expect((await request(app).put(api('/settings/system')).set('Authorization', superAdmin).send({ ...body, debug: true })).status).toBe(400);
    expect(fakeDb.setting.upsert).not.toHaveBeenCalled();
    expect(fakeDb.auditLog.create).not.toHaveBeenCalled();
  });

  it('super_admin only', async () => {
    expect((await request(app).get(api('/settings/system')).set('Authorization', admin)).status).toBe(403);
    expect((await request(app).put(api('/settings/system')).set('Authorization', admin).send(body)).status).toBe(403);
  });
});

/* ───────────── Audit logs ───────────── */

describe('audit logs (super_admin)', () => {
  const row = { id: 'a1', action: 'export', resource: 'report', resourceLabel: 'incidents · 2026-12-01 – 2026-12-24', resourceId: 'incidents', ipAddress: '10.0.0.1', createdAt: new Date('2026-12-24T04:00:00Z'), performedBy: { name: 'Kavya Admin', role: 'admin' } };

  it('newest first, paged, mapped to AuditLog; never `changes`', async () => {
    fakeDb.auditLog.findMany.mockResolvedValue([row]);
    fakeDb.auditLog.count.mockResolvedValue(41);
    const res = await request(app).get(api('/audit-logs?page=3&limit=20')).set('Authorization', superAdmin);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([{ _id: 'a1', actor: { name: 'Kavya Admin', role: 'admin' }, action: 'export', entity: 'report', entityLabel: row.resourceLabel, ip: '10.0.0.1', createdAt: '2026-12-24T04:00:00.000Z' }]);
    expect(res.body.pagination).toMatchObject({ page: 3, limit: 20, total: 41 });
    expect(fakeDb.auditLog.findMany.mock.calls[0]![0]).toMatchObject({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: 40, take: 20 });
    expect((fakeDb.auditLog.findMany.mock.calls[0]![0] as unknown as { select: Record<string, unknown> }).select).not.toHaveProperty('changes');
  });

  it('search: actor name, record label, or an action / resource name', async () => {
    await request(app).get(api('/audit-logs?search=Export')).set('Authorization', superAdmin);
    expect((fakeDb.auditLog.findMany.mock.calls[0]![0] as unknown as { where: unknown }).where).toEqual({
      OR: [{ performedBy: { name: { contains: 'Export', mode: 'insensitive' } } }, { resourceLabel: { contains: 'Export', mode: 'insensitive' } }, { action: 'export' }],
    });
  });

  it('super_admin only; read-only (no write routes exist)', async () => {
    expect((await request(app).get(api('/audit-logs')).set('Authorization', admin)).status).toBe(403);
    expect((await request(app).delete(api('/audit-logs')).set('Authorization', superAdmin)).status).toBe(404);
  });

  it('writeAudit redacts secret-looking keys at any depth before storing `changes`', async () => {
    expect(redactSecrets({ password: 'p', nested: { otp: '1', name: 'ok', refreshTokenHash: 'h' }, list: [{ apiKey: 'k' }], govIdNumber: '1234' })).toEqual({
      password: REDACTED,
      nested: { otp: REDACTED, name: 'ok', refreshTokenHash: REDACTED },
      list: [{ apiKey: REDACTED }],
      govIdNumber: REDACTED,
    });
    await writeAudit(fakeDb as never, { action: 'password_change', resource: 'user', resourceId: STAFF, performedById: STAFF, changes: { newPassword: 'secret-1', method: 'otp_reset' } }, { ip: '1.1.1.1', userAgent: 'x', requestId: 'r', platform: 'web', language: 'en' } as never);
    expect(fakeDb.auditLog.create.mock.calls[0]![0]).toMatchObject({ data: { changes: { newPassword: REDACTED, method: 'otp_reset' } } });
    expect(T('09:00')).toBeInstanceOf(Date);
  });
});

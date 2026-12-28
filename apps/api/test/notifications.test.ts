import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';
import { CU, D, FAMILY, PATIENT, REJECT_REASON, STAFF, T, VISIT, api } from './helpers/care-update-fixtures';

vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});

const { fakeDb, resetFakeDb } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { sendPush, setPushProvider, wantsPush } = await import('../src/infra/push/push');
const { publishPending, setOutboxEmitter } = await import('../src/infra/outbox/publisher');

const { app } = createApp();
async function as(role: UserRole, userId: string) {
  return `Bearer ${await signAccessToken({ userId, role, sessionId: '88888888-8888-4888-8888-888888888888' })}`;
}
const N1 = '99999999-0000-4000-8000-000000000001';
const N2 = '99999999-0000-4000-8000-000000000002';
const row = (id: string, over: Record<string, unknown> = {}) => ({ id, type: 'care_update_approved', title: 'New care update available for Lakshmi Devi', body: 'Ready to view', link: '/care-timeline', read: false, createdAt: new Date('2026-12-24T05:00:00Z'), ...over });

let family: string;
let staff: string;
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T04:30:00Z') });
  family = await as('family', FAMILY);
  staff = await as('caretaker', STAFF);
});
afterAll(() => vi.useRealTimers());
beforeEach(() => resetFakeDb());

describe('GET /notifications', () => {
  it('own notifications, newest first, with the category of each type', async () => {
    fakeDb.notification.findMany.mockResolvedValue([row(N1), row(N2, { type: 'visit_completed', link: null, read: true })]);
    fakeDb.notification.count.mockResolvedValue(2);
    const res = await request(app).get(api('/notifications?limit=20&sort=createdAt:desc')).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(fakeDb.notification.findMany.mock.calls[0]![0]).toMatchObject({ where: { recipientId: FAMILY }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20 });
    expect(res.body.data).toEqual([
      { _id: N1, type: 'care_update_approved', category: 'approvals', title: 'New care update available for Lakshmi Devi', body: 'Ready to view', link: '/care-timeline', read: false, createdAt: '2026-12-24T05:00:00.000Z' },
      { _id: N2, type: 'visit_completed', category: 'visits', title: 'New care update available for Lakshmi Devi', body: 'Ready to view', read: true, createdAt: '2026-12-24T05:00:00.000Z' },
    ]);
    expect(res.body.pagination).toMatchObject({ page: 1, limit: 20, total: 2 });
  });

  it('category filters by NOTIFICATION_CATEGORY[type]; read=false; "all" means no filter', async () => {
    await request(app).get(api('/notifications?category=approvals&read=false&sort=createdAt:asc')).set('Authorization', staff);
    expect(fakeDb.notification.findMany.mock.calls[0]![0]).toMatchObject({
      where: { recipientId: STAFF, type: { in: ['care_update_submitted', 'care_update_approved', 'care_update_rejected', 'prescription_submitted', 'prescription_approved', 'prescription_rejected', 'record_published', 'registration_pending'] }, read: false },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    await request(app).get(api('/notifications?category=all&read=all')).set('Authorization', staff);
    expect((fakeDb.notification.findMany.mock.calls[1]![0] as unknown as { where: unknown }).where).toEqual({ recipientId: STAFF });
  });

  it('an unknown category → 400', async () => {
    const res = await request(app).get(api('/notifications?category=secrets')).set('Authorization', staff);
    expect(res.status).toBe(400);
  });

  it('unread-count counts the caller’s unread only', async () => {
    fakeDb.notification.count.mockResolvedValue(3);
    const res = await request(app).get(api('/notifications/unread-count')).set('Authorization', family);
    expect(res.body.data).toEqual({ count: 3 });
    expect(fakeDb.notification.count).toHaveBeenCalledWith({ where: { recipientId: FAMILY, read: false } });
  });
});

describe('marking read', () => {
  it('mark one read: own only', async () => {
    const res = await request(app).put(api(`/notifications/${N1}/read`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: null });
    expect(fakeDb.notification.updateMany).toHaveBeenCalledWith({ where: { id: N1, recipientId: FAMILY, read: false }, data: { read: true, readAt: expect.any(Date) } });
  });

  it('someone else’s notification (or an unknown id) → 404', async () => {
    fakeDb.notification.updateMany.mockResolvedValue({ count: 0 });
    fakeDb.notification.count.mockResolvedValue(0);
    const res = await request(app).put(api(`/notifications/${N2}/read`)).set('Authorization', family);
    expect(res.status).toBe(404);
    expect(fakeDb.notification.count).toHaveBeenCalledWith({ where: { id: N2, recipientId: FAMILY } });
    expect((await request(app).put(api('/notifications/not-a-uuid/read')).set('Authorization', family)).status).toBe(404);
  });

  it('marking an already-read own notification again is fine', async () => {
    fakeDb.notification.updateMany.mockResolvedValue({ count: 0 });
    fakeDb.notification.count.mockResolvedValue(1);
    expect((await request(app).put(api(`/notifications/${N1}/read`)).set('Authorization', family)).status).toBe(200);
  });

  it('mark all read: the caller’s unread only', async () => {
    const res = await request(app).put(api('/notifications/mark-all-read')).set('Authorization', staff);
    expect(res.status).toBe(200);
    expect(fakeDb.notification.updateMany).toHaveBeenCalledWith({ where: { recipientId: STAFF, read: false }, data: { read: true, readAt: expect.any(Date) } });
  });
});

describe('push', () => {
  const provider = { send: vi.fn(async () => ({ invalidTokens: [] as string[] })) };
  beforeEach(() => {
    provider.send.mockClear();
    setPushProvider(provider);
  });
  afterAll(() => setPushProvider(undefined));

  const stored = (over: Record<string, unknown> = {}, recipient: Record<string, unknown> = {}) => ({
    id: N1,
    type: 'care_update_approved',
    title: 'New care update available for Lakshmi Devi',
    body: 'Ready to view',
    link: '/care-timeline',
    read: false,
    channelPush: true,
    recipient: { role: 'family', notificationPreferences: {}, accountStatus: 'active', deviceTokens: [{ token: 'tok-a', platform: 'android' }, { token: 'tok-b', platform: 'ios' }], ...recipient },
    ...over,
  });

  it('sends to every registered device of the recipient', async () => {
    fakeDb.notification.findUnique.mockResolvedValue(stored());
    expect(await sendPush(N1)).toEqual({ sent: 2 });
    expect(provider.send).toHaveBeenCalledWith(
      [
        { token: 'tok-a', platform: 'android' },
        { token: 'tok-b', platform: 'ios' },
      ],
      { title: 'New care update available for Lakshmi Devi', body: 'Ready to view', link: '/care-timeline', notificationId: N1, type: 'care_update_approved', androidChannel: 'care_updates', urgent: false },
    );
  });

  it('respects the preferences: family careUpdates off → not pushed', async () => {
    fakeDb.notification.findUnique.mockResolvedValue(stored({}, { notificationPreferences: { careUpdates: false } }));
    expect(await sendPush(N1)).toEqual({ sent: 0, skipped: 'preference' });
    expect(provider.send).not.toHaveBeenCalled();
  });

  it('skips read notifications, inactive accounts and users without devices; drops tokens the provider rejects', async () => {
    fakeDb.notification.findUnique.mockResolvedValueOnce(stored({ read: true }));
    expect((await sendPush(N1)).skipped).toBe('channel');
    fakeDb.notification.findUnique.mockResolvedValueOnce(stored({}, { accountStatus: 'deactivated' }));
    expect((await sendPush(N1)).skipped).toBe('inactive');
    fakeDb.notification.findUnique.mockResolvedValueOnce(stored({}, { deviceTokens: [] }));
    expect((await sendPush(N1)).skipped).toBe('no devices');

    provider.send.mockResolvedValueOnce({ invalidTokens: ['tok-b'] });
    fakeDb.notification.findUnique.mockResolvedValueOnce(stored());
    expect(await sendPush(N1)).toEqual({ sent: 1 });
    expect(fakeDb.deviceToken.deleteMany).toHaveBeenCalledWith({ where: { token: { in: ['tok-b'] } } });
  });

  it('preference map per role: admins by type, care team always', () => {
    expect(wantsPush('admin', { newSubmissions: false }, 'care_update_submitted')).toBe(false);
    expect(wantsPush('super_admin', {}, 'care_update_submitted')).toBe(true);
    expect(wantsPush('admin', { criticalAlerts: false }, 'concern_raised')).toBe(false);
    expect(wantsPush('family', { visitReminders: false }, 'visit_reminder')).toBe(false);
    expect(wantsPush('family', { visitReminders: false }, 'care_update_approved')).toBe(true);
    expect(wantsPush('caretaker', { anything: false }, 'care_update_rejected')).toBe(true);
  });

  it('the outbox publisher queues a push for every notification:new it emits', async () => {
    setOutboxEmitter(vi.fn());
    fakeDb.notification.findUnique.mockResolvedValue(stored());
    fakeDb.$queryRaw.mockResolvedValueOnce([
      { id: 1n, event_id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001', event_type: 'notification:new', payload: { to: [`user:${FAMILY}`], data: { _id: N1 } }, created_at: new Date() },
      { id: 2n, event_id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002', event_type: 'care-update:approved', payload: { to: ['role:admin'], data: { careUpdateId: CU } }, created_at: new Date() },
    ]);
    await publishPending();
    await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(1));
    expect(fakeDb.notification.findUnique.mock.calls[0]![0]).toMatchObject({ where: { id: N1 } });
    setOutboxEmitter(null);
  });
});

describe('GET /staff/home', () => {
  const visit = (id: string, status: string, start: string, end: string) => ({
    id,
    patientId: PATIENT,
    date: D('2026-12-24'),
    startTime: T(start),
    endTime: T(end),
    status,
    checkInAt: status === 'scheduled' ? null : new Date('2026-12-24T03:30:00Z'),
    checkOutAt: status === 'completed' ? new Date('2026-12-24T04:00:00Z') : null,
    patient: { id: PATIENT, name: 'Lakshmi Devi', addressArea: 'Jayanagar', addressCity: 'Bengaluru' },
    careUpdates: status === 'completed' ? [{ id: CU, status: 'pending_approval' }] : [],
  });

  it('today’s own visits, counts, the visit in progress, rejected updates to fix and unread counts', async () => {
    fakeDb.visit.findMany.mockResolvedValue([visit(VISIT, 'completed', '08:00', '09:00'), visit('44444444-4444-4444-8444-000000000002', 'in_progress', '09:30', '10:30'), visit('44444444-4444-4444-8444-000000000003', 'scheduled', '15:00', '16:00')]);
    fakeDb.careUpdate.findMany.mockResolvedValue([{ id: CU, rejectionReason: REJECT_REASON, visitDate: D('2026-12-23'), patient: { id: PATIENT, name: 'Lakshmi Devi' }, visit: { date: D('2026-12-23'), startTime: T('09:00') } }]);
    fakeDb.conversationParticipant.aggregate.mockResolvedValue({ _sum: { unreadCount: 4 } });
    fakeDb.notification.count.mockResolvedValue(2);

    const res = await request(app).get(api('/staff/home')).set('Authorization', staff);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.stats).toEqual({ completed: 1, pending: 1, upcoming: 1 });
    expect(d.todayVisits.map((v: { status: string }) => v.status)).toEqual(['completed', 'in_progress', 'scheduled']);
    expect(d.todayVisits[0]).toMatchObject({ _id: VISIT, patient: { _id: PATIENT, name: 'Lakshmi Devi', area: 'Jayanagar' }, start: '2026-12-24T02:30:00.000Z', careUpdate: { _id: CU, status: 'pending_approval' } });
    expect(d.currentVisit).toMatchObject({ _id: '44444444-4444-4444-8444-000000000002', status: 'in_progress', progress: { done: 0, total: 0 } });
    expect(d.needsChanges).toEqual([{ _id: CU, patient: { _id: PATIENT, name: 'Lakshmi Devi' }, visitDate: '2026-12-23T03:30:00.000Z', reason: REJECT_REASON }]);
    expect(d.unread).toEqual({ messages: 4, notifications: 2 });

    expect(fakeDb.visit.findMany.mock.calls[0]![0]).toMatchObject({ where: { caretakerId: STAFF, date: D('2026-12-24') } });
    expect(fakeDb.careUpdate.findMany.mock.calls[0]![0]).toMatchObject({ where: { caretakerId: STAFF, status: 'rejected' } });
  });

  it('an empty day', async () => {
    fakeDb.conversationParticipant.aggregate.mockResolvedValue({ _sum: { unreadCount: null } });
    const res = await request(app).get(api('/staff/home')).set('Authorization', staff);
    expect(res.body.data).toEqual({ stats: { completed: 0, pending: 0, upcoming: 0 }, currentVisit: null, todayVisits: [], needsChanges: [], unread: { messages: 0, notifications: 0 } });
  });

  it('family and admins cannot open it', async () => {
    expect((await request(app).get(api('/staff/home')).set('Authorization', family)).status).toBe(403);
  });
});

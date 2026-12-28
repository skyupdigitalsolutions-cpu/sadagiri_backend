import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { io as connect, type Socket } from 'socket.io-client';
import type { ClientToServer, ServerToClient } from '@fc/contracts';

vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});

const { fakeDb, resetFakeDb } = await import('./helpers/fake-db');
const { addEvent } = await import('../src/infra/outbox/outbox');
const { publishPending, setOutboxEmitter } = await import('../src/infra/outbox/publisher');
const { attachRealtime, closeRealtime } = await import('../src/realtime/gateway');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { markSessionsRevoked } = await import('../src/modules/auth/session-revocation');

const FAMILY = '11111111-1111-4111-8111-111111111111';
const SESSION = '22222222-2222-4222-8222-222222222222';
const PATIENT = '33333333-3333-4333-8333-333333333333';

const row = (id: number, event: string, payload: object, at = new Date('2026-12-24T09:00:00Z')) => ({
  id: BigInt(id),
  event_id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(id).padStart(12, '0')}`,
  event_type: event,
  payload,
  created_at: at,
});

beforeEach(() => {
  resetFakeDb();
});

/* ───────────── Writing ───────────── */
describe('addEvent', () => {
  it('stores the event, its rooms and the aggregate in the caller’s transaction', async () => {
    await addEvent(fakeDb as never, 'family:access-revoked', { to: [`user:${FAMILY}`, `user:${FAMILY}`], data: { patientId: PATIENT }, aggregate: { type: 'family_link', id: PATIENT }, then: 'disconnect' });
    expect(fakeDb.outboxEvent.create).toHaveBeenCalledWith({
      data: {
        aggregateType: 'family_link',
        aggregateId: PATIENT,
        eventType: 'family:access-revoked',
        payload: { to: [`user:${FAMILY}`], data: { patientId: PATIENT }, then: 'disconnect' },
      },
    });
  });
});

/* ───────────── Publishing ───────────── */
describe('publishPending', () => {
  it('does nothing until Socket.IO is attached (tests, scripts)', async () => {
    setOutboxEmitter(null);
    await publishPending();
    expect(fakeDb.$transaction).not.toHaveBeenCalled();
  });

  it('emits each row with eventId and at, then marks it published; a failed emit is retried later', async () => {
    const emit = vi.fn((_to: readonly string[], event: string) => {
      if (event === 'care-team:changed') throw new Error('adapter down');
    });
    setOutboxEmitter(emit);
    fakeDb.$queryRaw.mockResolvedValueOnce([
      row(1, 'account:deactivated', { to: [`user:${FAMILY}`], data: {}, then: 'disconnect' }),
      row(2, 'notification:new', { to: [`user:${FAMILY}`], data: { _id: 'n1', title: 'Access removed' } }),
      row(3, 'care-team:changed', { to: [`patient:${PATIENT}:family`], data: { patientId: PATIENT } }),
    ]);
    await publishPending();

    expect(emit).toHaveBeenNthCalledWith(1, [`user:${FAMILY}`], 'account:deactivated', { eventId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001', at: '2026-12-24T09:00:00.000Z' }, 'disconnect');
    // notification:new carries the Notification itself (no `at`).
    expect(emit).toHaveBeenNthCalledWith(2, [`user:${FAMILY}`], 'notification:new', { _id: 'n1', title: 'Access removed', eventId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002' }, undefined);
    expect(fakeDb.outboxEvent.updateMany).toHaveBeenCalledWith({ where: { id: { in: [1n, 2n] } }, data: { publishedAt: expect.any(Date), attempts: { increment: 1 } } });
    expect(fakeDb.outboxEvent.updateMany).toHaveBeenCalledWith({ where: { id: { in: [3n] } }, data: { attempts: { increment: 1 } } });
    // Rows are claimed with SKIP LOCKED so several API processes never send the same event.
    const sql = (fakeDb.$queryRaw.mock.calls[0]![0] as unknown as TemplateStringsArray).join('?');
    expect(sql).toMatch(/published_at IS NULL/);
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    setOutboxEmitter(null);
  });
});

/* ───────────── Through Socket.IO ───────────── */
describe('realtime delivery', () => {
  let server: HttpServer;
  let url: string;

  beforeAll(async () => {
    server = createServer();
    attachRealtime(server);
    await new Promise<void>((r) => server.listen(0, r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await closeRealtime();
    await new Promise((r) => server.close(r));
  });

  async function connectAs(role: 'family' | 'caretaker', userId = FAMILY, sessionId = SESSION): Promise<Socket<ServerToClient, ClientToServer>> {
    const token = await signAccessToken({ userId, role, sessionId });
    const socket: Socket<ServerToClient, ClientToServer> = connect(url, { path: '/socket.io', transports: ['websocket'], auth: { token }, reconnection: false, forceNew: true });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    // Let the server finish joining the patient rooms (async database lookup).
    await new Promise((r) => setTimeout(r, 50));
    return socket;
  }

  it('rejects a socket without a valid token', async () => {
    const socket = connect(url, { path: '/socket.io', transports: ['websocket'], auth: { token: 'nope' }, reconnection: false, forceNew: true });
    const err = await new Promise<Error>((resolve) => socket.once('connect_error', resolve));
    expect(err.message).toBe('UNAUTHORIZED');
    socket.close();
  });

  it('joins the family member to their patient room (from the active link) and delivers events for it', async () => {
    fakeDb.familyLink.findMany.mockResolvedValue([{ patientId: PATIENT }]);
    const socket = await connectAs('family');
    expect(fakeDb.familyLink.findMany).toHaveBeenCalledWith({ where: { familyUserId: FAMILY, status: 'active' }, select: { patientId: true } });

    const got = new Promise((resolve) => socket.once('care-team:changed', resolve));
    fakeDb.$queryRaw.mockResolvedValueOnce([row(10, 'care-team:changed', { to: [`patient:${PATIENT}:family`], data: { patientId: PATIENT } })]);
    await publishPending();
    expect(await got).toEqual({ patientId: PATIENT, eventId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000010', at: '2026-12-24T09:00:00.000Z' });
    socket.close();
  });

  it('staff join the rooms of their current assignments only', async () => {
    fakeDb.patientAssignment.findMany.mockResolvedValue([{ patientId: PATIENT }]);
    const socket = await connectAs('caretaker', '44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555');
    expect(fakeDb.patientAssignment.findMany).toHaveBeenCalledWith({ where: { staffId: '44444444-4444-4444-8444-444444444444', unassignedAt: null }, select: { patientId: true } });
    socket.close();
  });

  it('account:deactivated reaches the user before their sockets are closed', async () => {
    const socket = await connectAs('family');
    const order: string[] = [];
    socket.on('account:deactivated', () => order.push('event'));
    const closed = new Promise<string>((resolve) => socket.once('disconnect', (reason) => resolve(reason)));

    // As the deactivate command does: the session is revoked, and the outbox row is published.
    await markSessionsRevoked([SESSION], 'deactivated');
    fakeDb.$queryRaw.mockResolvedValueOnce([row(20, 'account:deactivated', { to: [`user:${FAMILY}`], data: {}, then: 'disconnect' })]);
    await publishPending();

    const reason = await closed;
    order.push('disconnect');
    expect(order).toEqual(['event', 'disconnect']);
    expect(reason).toBe('io server disconnect');

    // The revoked session cannot reconnect.
    const token = await signAccessToken({ userId: FAMILY, role: 'family', sessionId: SESSION });
    const again = connect(url, { path: '/socket.io', transports: ['websocket'], auth: { token }, reconnection: false, forceNew: true });
    expect((await new Promise<Error>((resolve) => again.once('connect_error', resolve))).message).toBe('UNAUTHORIZED');
    again.close();
  });
});

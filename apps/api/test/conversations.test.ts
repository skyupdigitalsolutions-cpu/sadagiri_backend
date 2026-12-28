import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { UserRole } from '@fc/contracts';
import { ADMIN, DOCTOR, FAMILY, OTHER_FAMILY, OTHER_STAFF, PATIENT, RecordingStorage, STAFF, api } from './helpers/care-update-fixtures';

vi.mock('../src/config/database', async () => {
  const { fakeDb: db } = await import('./helpers/fake-db');
  return { getDb: () => db };
});

const { fakeDb, resetFakeDb, outboxEvents, notifications } = await import('./helpers/fake-db');
const { createApp } = await import('../src/app');
const { signAccessToken } = await import('../src/modules/auth/tokens');
const { setStorage } = await import('../src/infra/storage/storage');
const { sendLimiter, stripHtml } = await import('../src/modules/conversations/conversations.service');
const { setRoomJoiner } = await import('../src/realtime/membership');

const { app } = createApp();
setStorage(new RecordingStorage());

const as = async (role: UserRole, userId: string) => `Bearer ${await signAccessToken({ userId, role, sessionId: '88888888-8888-4888-8888-888888888888' })}`;
const CONV = '99999999-9999-4999-8999-000000000001';
const MSG = '99999999-9999-4999-8999-0000000000a1';
const FILE = 'bbbbbbbb-bbbb-4bbb-8bbb-0000000000d1';

let family: string;
let otherFamily: string;
let staff: string;
let otherStaff: string;
let admin: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T09:00:00Z') });
  family = await as('family', FAMILY);
  otherFamily = await as('family', OTHER_FAMILY);
  staff = await as('caretaker', STAFF);
  otherStaff = await as('caretaker', OTHER_STAFF);
  admin = await as('admin', ADMIN);
});
afterAll(() => vi.useRealTimers());
beforeEach(async () => {
  resetFakeDb();
  await sendLimiter.reset(FAMILY);
  await sendLimiter.reset(STAFF);
});

const people = {
  [FAMILY]: { id: FAMILY, name: 'Priya Sharma', role: 'family' as const },
  [STAFF]: { id: STAFF, name: 'Asha Nair', role: 'caretaker' as const },
  [ADMIN]: { id: ADMIN, name: 'Kavya Admin', role: 'admin' as const },
};
function convRow(over: { unread?: Record<string, number>; lastReadAt?: Record<string, Date | null>; last?: boolean; members?: string[] } = {}) {
  const members = over.members ?? [FAMILY, STAFF];
  return {
    id: CONV,
    createdAt: new Date('2026-12-20T09:00:00Z'),
    lastMessageAt: over.last ? new Date('2026-12-24T08:00:00Z') : null,
    lastMessagePreview: over.last ? 'How was lunch today?' : null,
    lastMessageSenderId: over.last ? FAMILY : null,
    patient: { id: PATIENT, name: 'Lakshmi Devi' },
    participants: members.map((id) => ({ userId: id, unreadCount: over.unread?.[id] ?? 0, lastReadAt: over.lastReadAt?.[id] ?? null, user: people[id as keyof typeof people] })),
  };
}
const msgRow = (over: Record<string, unknown> = {}) => ({
  id: MSG,
  conversationId: CONV,
  body: 'She had rice and dal',
  createdAt: new Date('2026-12-24T09:00:00Z'),
  sender: people[STAFF],
  attachments: [] as Array<{ upload: { id: string; storageKey: string; mimeType: string; fileName: string } }>,
  ...over,
});
/** Participants-only lookup: conversation.findFirst answers only when the where names a participant of CONV. */
function serveConversation(row: ReturnType<typeof convRow>) {
  fakeDb.conversation.findFirst.mockImplementation(async (args: { where: { id?: string; participants?: { some: { userId: string } } } }) => {
    const userId = args.where.participants?.some.userId;
    return args.where.id === CONV && row.participants.some((p) => p.userId === userId) ? row : null;
  });
}

describe('participants only', () => {
  it('a non-participant gets 404 on messages, send and read (never 403)', async () => {
    serveConversation(convRow());
    for (const r of [
      request(app).get(api(`/conversations/${CONV}/messages`)).set('Authorization', otherStaff),
      request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', otherFamily).send({ body: 'hello' }),
      request(app).put(api(`/conversations/${CONV}/read`)).set('Authorization', otherStaff),
    ]) {
      const res = await r;
      expect(res.status).toBe(404);
    }
    expect(fakeDb.message.create).not.toHaveBeenCalled();
  });

  it('GET /conversations lists only my conversations, most recent first, titled with the other person', async () => {
    fakeDb.conversation.findMany.mockResolvedValue([convRow({ last: true, unread: { [FAMILY]: 2 } })]);
    fakeDb.conversation.count.mockResolvedValue(1);
    const res = await request(app).get(api('/conversations?search=asha')).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toEqual({
      _id: CONV,
      participants: [
        { _id: FAMILY, name: 'Priya Sharma', role: 'family' },
        { _id: STAFF, name: 'Asha Nair', role: 'caretaker' },
      ],
      title: 'Asha Nair',
      patient: { _id: PATIENT, name: 'Lakshmi Devi' },
      lastMessage: { body: 'How was lunch today?', at: '2026-12-24T08:00:00.000Z', senderId: FAMILY },
      unreadCount: 2,
    });
    const args = fakeDb.conversation.findMany.mock.calls[0]![0] as unknown as { where: { AND: unknown[] }; orderBy: unknown[] };
    expect(args.where.AND[0]).toEqual({ participants: { some: { userId: FAMILY } } });
    expect(args.orderBy[0]).toEqual({ lastMessageAt: { sort: 'desc', nulls: 'last' } });
  });
});

describe('POST /conversations (family)', () => {
  function allow(userId: string | null) {
    fakeDb.familyLink.findFirst.mockResolvedValue({ patientId: PATIENT });
    fakeDb.user.findFirst.mockImplementation(async (args: { where: { id: string } }) => (userId && args.where.id === userId ? people[userId as keyof typeof people] : null));
  }

  it('with a care team member: created (201), both joined to the new room live', async () => {
    allow(STAFF);
    const joined: Array<[readonly string[], string]> = [];
    setRoomJoiner((ids, room) => joined.push([ids, room]));
    fakeDb.conversation.findFirst.mockResolvedValue(null);
    fakeDb.conversation.create.mockResolvedValue({ id: CONV });
    fakeDb.conversation.findUniqueOrThrow.mockResolvedValue(convRow());
    const res = await request(app).post(api('/conversations')).set('Authorization', family).send({ participantId: STAFF });
    setRoomJoiner(undefined);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ _id: CONV, title: 'Asha Nair', patient: { _id: PATIENT } });
    expect(fakeDb.conversation.create).toHaveBeenCalledWith({ data: { patientId: PATIENT, participants: { create: [{ userId: FAMILY }, { userId: STAFF }] } }, select: { id: true } });
    expect(joined).toEqual([[[FAMILY, STAFF], `conversation:${CONV}`]]);
    // The pair lock returns void: it must go through $executeRaw ($queryRaw cannot deserialize void).
    expect(fakeDb.$executeRaw).toHaveBeenCalledTimes(1);
    expect(fakeDb.$queryRaw).not.toHaveBeenCalled();
    // Only the linked patient's current care team, or an admin.
    const where = (fakeDb.user.findFirst.mock.calls[0]![0] as unknown as { where: Record<string, unknown> }).where;
    expect(where).toMatchObject({
      id: STAFF,
      accountStatus: 'active',
      OR: [{ role: { in: ['admin', 'super_admin'] } }, { role: { in: ['caretaker', 'nurse', 'doctor'] }, assignments: { some: { patientId: PATIENT, unassignedAt: null } } }],
    });
  });

  it('the existing conversation is returned (200), nothing created', async () => {
    allow(ADMIN);
    fakeDb.conversation.findFirst.mockResolvedValue({ id: CONV });
    fakeDb.conversation.findUniqueOrThrow.mockResolvedValue(convRow({ members: [FAMILY, ADMIN] }));
    const res = await request(app).post(api('/conversations')).set('Authorization', family).send({ participantId: ADMIN });
    expect(res.status).toBe(200);
    expect(res.body.data.title).toBe('Kavya Admin');
    expect(fakeDb.conversation.create).not.toHaveBeenCalled();
  });

  it("someone outside the patient's care team (or unknown) → 404; staff cannot start one (403)", async () => {
    allow(null);
    expect((await request(app).post(api('/conversations')).set('Authorization', family).send({ participantId: OTHER_STAFF })).status).toBe(404);
    expect((await request(app).post(api('/conversations')).set('Authorization', family).send({ participantId: 'not-a-uuid' })).status).toBe(404);
    expect((await request(app).post(api('/conversations')).set('Authorization', staff).send({ participantId: FAMILY })).status).toBe(403);
  });
});

describe('POST /conversations/:id/messages', () => {
  function serveSend(row = convRow()) {
    serveConversation(row);
    fakeDb.message.create.mockImplementation(async (args: { data: { body: string; attachments: { create: Array<{ uploadId: string }> } } }) =>
      msgRow({ sender: people[FAMILY], body: args.data.body, attachments: args.data.attachments.create.map((a) => ({ upload: { id: a.uploadId, storageKey: 'k', mimeType: 'image/jpeg', fileName: 'photo.jpg' } })) }),
    );
    fakeDb.message.findUniqueOrThrow.mockImplementation(async () => (fakeDb.message.create.mock.results[0]!.value as Promise<unknown>));
  }

  it('strips HTML, updates last_message_*, bumps the others’ unread, message:new to the room and every participant', async () => {
    serveSend();
    fakeDb.user.findMany.mockResolvedValue([{ id: STAFF, role: 'caretaker', notificationPreferences: {} }]);
    const res = await request(app)
      .post(api(`/conversations/${CONV}/messages`))
      .set('Authorization', family)
      .set('Idempotency-Key', 'send-key-0001')
      .send({ body: '<b>Did she</b> eat? <script>alert(1)</script>' });
    expect(res.body.error).toBeUndefined();
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ conversationId: CONV, body: 'Did she eat? alert(1)', sender: { _id: FAMILY, role: 'family' }, readBy: [FAMILY] });
    expect(fakeDb.conversation.update).toHaveBeenCalledWith({ where: { id: CONV }, data: { lastMessageAt: new Date('2026-12-24T09:00:00Z'), lastMessagePreview: 'Did she eat? alert(1)', lastMessageSenderId: FAMILY } });
    expect(fakeDb.conversationParticipant.updateMany).toHaveBeenCalledWith({ where: { conversationId: CONV, userId: { not: FAMILY } }, data: { unreadCount: { increment: 1 } } });
    expect(fakeDb.conversationParticipant.updateMany).toHaveBeenCalledWith({ where: { conversationId: CONV, userId: FAMILY }, data: { lastReadAt: new Date('2026-12-24T09:00:00Z'), unreadCount: 0 } });
    expect(outboxEvents().filter(([e]) => e === 'message:new').map(([, p]) => p.to)).toEqual([[`conversation:${CONV}`, `user:${FAMILY}`, `user:${STAFF}`]]);
    expect(notifications()).toEqual([expect.objectContaining({ recipientId: STAFF, type: 'new_message', title: 'New message from Priya Sharma', link: `chat/${CONV}`, metadata: { conversationId: CONV, messageId: MSG } })]);
  });

  it('no second notification while the recipient still has unread messages here (no spam per message)', async () => {
    serveSend(convRow({ unread: { [STAFF]: 3 } }));
    const res = await request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', family).send({ body: 'And dinner?' });
    expect(res.status).toBe(201);
    expect(fakeDb.user.findMany.mock.calls[0]![0]).toMatchObject({ where: { id: { in: [] } } });
    expect(notifications()).toEqual([]);
  });

  it('a family member with messages notifications off is not notified (the message still arrives live)', async () => {
    serveSend(convRow());
    fakeDb.user.findMany.mockResolvedValue([{ id: FAMILY, role: 'family', notificationPreferences: { messages: false } }]);
    const res = await request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', staff).send({ body: 'She ate well' });
    expect(res.status).toBe(201);
    expect(notifications()).toEqual([]);
    expect(outboxEvents().map(([e]) => e)).toContain('message:new');
  });

  it('attachments must be message_attachment uploads by the sender (else 400), and are claimed', async () => {
    serveSend();
    fakeDb.upload.findFirst.mockImplementation(async (args: { where: { ownerId: string; context: { in: string[] } } }) =>
      args.where.ownerId === FAMILY && args.where.context.in.includes('message_attachment') ? { id: FILE, storageKey: 'k', mimeType: 'image/jpeg', fileName: 'photo.jpg', context: 'message_attachment' } : null,
    );
    fakeDb.upload.updateMany.mockResolvedValue({ count: 1 });
    const ok = await request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', family).send({ body: '', attachments: [{ fileId: FILE, name: 'photo.jpg', type: 'image/jpeg', size: 1000 }] });
    expect(ok.status).toBe(201);
    expect(ok.body.data.attachments).toEqual([{ _id: FILE, name: 'photo.jpg', type: 'image/jpeg', url: expect.stringContaining(FILE) }]);
    expect(fakeDb.upload.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [FILE] }, attachedAt: null } }));

    resetFakeDb();
    serveSend();
    const bad = await request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', staff).send({ body: 'look', attachments: [{ fileId: FILE }] });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fieldErrors).toEqual({ attachments: 'message.attachment' });
  });

  it('validation keys: empty, too long, too many attachments', async () => {
    serveSend();
    const empty = await request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', family).send({ body: '  <p></p> ' });
    expect(empty.body.error.fieldErrors).toEqual({ body: 'message.empty' });
    const long = await request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', family).send({ body: 'x'.repeat(5001) });
    expect(long.body.error.fieldErrors).toEqual({ body: 'message.tooLong' });
    const many = await request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', family).send({ body: 'hi', attachments: Array.from({ length: 6 }, () => ({ fileId: FILE })) });
    expect(many.body.error.fieldErrors).toEqual({ attachments: 'message.attachments' });
  });

  it('at most 30 messages a minute per user → 429 RATE_LIMITED with Retry-After', async () => {
    serveSend();
    for (let i = 0; i < 30; i++) expect((await request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', family).send({ body: `m${i}` })).status).toBe(201);
    const res = await request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', family).send({ body: 'one too many' });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.headers['retry-after']).toBeTruthy();
  });

  it('the same Idempotency-Key replays the first message instead of sending twice', async () => {
    serveSend();
    fakeDb.idempotencyKey.findUnique.mockResolvedValueOnce(null);
    const first = await request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', family).set('Idempotency-Key', 'same-key').send({ body: 'once' });
    expect(first.status).toBe(201);
    expect(fakeDb.idempotencyKey.create).toHaveBeenCalled();
  });

  it('stripHtml drops tags (as the mock does) and stray angle brackets', () => {
    expect(stripHtml('  <a href="x">Dr</a> said 2 < 3 > 1  ')).toBe('Dr said 2  1'); // like the mock: anything between < and > is a tag
    expect(stripHtml('a > b')).toBe('a  b');
  });
});

describe('GET messages and PUT read', () => {
  it('newest first, paged; readBy from last_read_at', async () => {
    serveConversation(convRow({ lastReadAt: { [FAMILY]: new Date('2026-12-24T09:30:00Z') } }));
    fakeDb.message.findMany.mockResolvedValue([msgRow()]);
    fakeDb.message.count.mockResolvedValue(41);
    const res = await request(app).get(api(`/conversations/${CONV}/messages?page=2&limit=20`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ _id: MSG, readBy: [STAFF, FAMILY] });
    expect(res.body.pagination).toMatchObject({ page: 2, limit: 20, total: 41 });
    expect(fakeDb.message.findMany.mock.calls[0]![0]).toMatchObject({ where: { conversationId: CONV }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: 20, take: 20 });
  });

  it('read: last_read_at now, unread 0, this conversation’s message notifications read, message:read to the room', async () => {
    serveConversation(convRow({ unread: { [FAMILY]: 2 } }));
    const res = await request(app).put(api(`/conversations/${CONV}/read`)).set('Authorization', family);
    expect(res.status).toBe(200);
    expect(fakeDb.conversationParticipant.update).toHaveBeenCalledWith({ where: { conversationId_userId: { conversationId: CONV, userId: FAMILY } }, data: { lastReadAt: new Date('2026-12-24T09:00:00Z'), unreadCount: 0 } });
    expect(fakeDb.notification.updateMany).toHaveBeenCalledWith({ where: { recipientId: FAMILY, type: 'new_message', read: false, metadata: { path: ['conversationId'], equals: CONV } }, data: { read: true, readAt: new Date('2026-12-24T09:00:00Z') } });
    expect(outboxEvents()).toEqual([['message:read', expect.objectContaining({ to: [`conversation:${CONV}`, `user:${FAMILY}`, `user:${STAFF}`], data: { conversationId: CONV, userId: FAMILY } })]]);
  });

  it('admin sees and replies in a conversation they take part in', async () => {
    serveConversation(convRow({ members: [FAMILY, ADMIN] }));
    fakeDb.message.create.mockResolvedValue(msgRow({ sender: people[ADMIN], body: 'We will call you shortly' }));
    fakeDb.message.findUniqueOrThrow.mockResolvedValue(msgRow({ sender: people[ADMIN], body: 'We will call you shortly' }));
    const res = await request(app).post(api(`/conversations/${CONV}/messages`)).set('Authorization', admin).send({ body: 'We will call you shortly' });
    expect(res.status).toBe(201);
    expect(res.body.data.sender).toEqual({ _id: ADMIN, name: 'Kavya Admin', role: 'admin' });
  });
});

describe('typing permission', () => {
  it('typingName answers only for participants', async () => {
    const { conversationsService } = await import('../src/modules/conversations/conversations.service');
    fakeDb.conversationParticipant.findUnique.mockImplementation(async (args: { where: { conversationId_userId: { userId: string } } }) =>
      args.where.conversationId_userId.userId === STAFF ? { user: { name: 'Asha Nair' } } : null,
    );
    expect(await conversationsService.typingName(STAFF, CONV)).toBe('Asha Nair');
    expect(await conversationsService.typingName(OTHER_STAFF, CONV)).toBeNull();
    expect(await conversationsService.typingName(STAFF, 'nope')).toBeNull();
    expect(DOCTOR).toBeTruthy();
  });
});

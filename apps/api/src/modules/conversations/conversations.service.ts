import { z } from 'zod';
import type { Conversation, Message, Pagination, UserRole } from '@fc/contracts';
import { getDb, type Tx } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import type { AuthContext } from '../../common/context';
import { notFound } from '../../common/errors';
import { pagination } from '../../common/http';
import { isUuid, pageQueryShape } from '../../common/schemas';
import { createLimiter } from '../../common/middleware/rate-limit';
import { addEvent } from '../../infra/outbox/outbox';
import { requestOutboxPublish } from '../../infra/outbox/publisher';
import { wantsPush } from '../../infra/push/push';
import { defaultDisposition, getStorage, storedFileSelect } from '../../infra/storage/storage';
import { rooms } from '../../realtime/rooms';
import { joinUsersToRoom } from '../../realtime/membership';
import { notify } from '../notifications/notify';
import { uploadClaims } from '../uploads/uploads.service';

/* ───────────── Schemas ───────────── */

export const conversationListQuery = z.object({ ...pageQueryShape, limit: z.coerce.number().int().min(1).max(100).default(50) });
export const messageListQuery = z.object({ page: pageQueryShape.page, limit: z.coerce.number().int().min(1).max(100).default(50) });
export const startBody = z.object({ participantId: z.string().trim().min(1, 'conversation.participant') });

const BODY_MAX = 5000;
const ATTACHMENTS_MAX = 5;
/** Tags and anything that looks like one go; the rest is kept as plain text (clients render it as text). */
export const stripHtml = (s: string) => s.replace(/<[^>]*>/g, '').replace(/[<>]/g, '').trim();

export const sendBody = z
  .object({
    body: z.string().max(BODY_MAX * 2, 'message.tooLong').default('').transform(stripHtml),
    attachments: z
      .array(z.object({ fileId: z.string().min(1, 'message.attachment'), name: z.string().max(255).optional(), type: z.string().max(100).optional(), size: z.number().optional() }))
      .max(ATTACHMENTS_MAX, 'message.attachments')
      .default([]),
  })
  .superRefine((v, ctx) => {
    if (v.body.length > BODY_MAX) ctx.addIssue({ code: 'custom', path: ['body'], message: 'message.tooLong' });
    if (!v.body && v.attachments.length === 0) ctx.addIssue({ code: 'custom', path: ['body'], message: 'message.empty' });
  });
type SendInput = z.output<typeof sendBody>;

/** Spec: at most 30 messages a minute per user (Redis-backed when REDIS_URL is set). */
export const sendLimiter = createLimiter({ name: 'message-send', points: 30, durationSeconds: 60, message: 'You are sending messages too quickly' });

/* ───────────── Rows and serializers ───────────── */

const personSelect = { id: true, name: true, role: true } as const;
const conversationSelect = {
  id: true,
  createdAt: true,
  lastMessageAt: true,
  lastMessagePreview: true,
  lastMessageSenderId: true,
  patient: { select: { id: true, name: true } },
  participants: { orderBy: { joinedAt: 'asc' }, select: { userId: true, unreadCount: true, lastReadAt: true, user: { select: personSelect } } },
} satisfies Prisma.ConversationSelect;
type ConversationRow = Prisma.ConversationGetPayload<{ select: typeof conversationSelect }>;

const messageSelect = {
  id: true,
  conversationId: true,
  body: true,
  createdAt: true,
  sender: { select: personSelect },
  attachments: { select: { upload: { select: storedFileSelect } } },
} satisfies Prisma.MessageSelect;
type MessageRow = Prisma.MessageGetPayload<{ select: typeof messageSelect }>;
type Reader = { userId: string; lastReadAt: Date | null };

const person = (u: { id: string; name: string; role: UserRole }) => ({ _id: u.id, name: u.name, role: u.role });

/** Title for the viewer: the other participants' names (care-mobile and family-web show the person they talk to). */
export function toConversation(row: ConversationRow, viewerId: string): Conversation {
  const others = row.participants.filter((p) => p.userId !== viewerId);
  const me = row.participants.find((p) => p.userId === viewerId);
  return {
    _id: row.id,
    participants: row.participants.map((p) => person(p.user)),
    title: others.map((p) => p.user.name).join(', ') || (me?.user.name ?? ''),
    patient: row.patient ? { _id: row.patient.id, name: row.patient.name } : null,
    lastMessage: row.lastMessageAt && row.lastMessageSenderId ? { body: row.lastMessagePreview ?? '', at: row.lastMessageAt.toISOString(), senderId: row.lastMessageSenderId } : null,
    unreadCount: me?.unreadCount ?? 0,
  };
}

/** readBy = the sender plus every participant whose last_read_at is at or after the message (schema note). */
export async function toMessage(row: MessageRow, readers: readonly Reader[]): Promise<Message> {
  const storage = getStorage();
  const attachments = await Promise.all(
    row.attachments.map(async ({ upload }) => {
      const { url } = await storage.signedUrl(upload, { disposition: defaultDisposition(upload.mimeType) });
      return { _id: upload.id, name: upload.fileName, url, type: upload.mimeType };
    }),
  );
  const readBy = new Set([row.sender.id, ...readers.filter((r) => r.lastReadAt && r.lastReadAt >= row.createdAt).map((r) => r.userId)]);
  return { _id: row.id, conversationId: row.conversationId, body: row.body, sender: person(row.sender), timestamp: row.createdAt.toISOString(), attachments, readBy: [...readBy] };
}

/* ───────────── Scope ───────────── */

const isParticipant = (userId: string): Prisma.ConversationWhereInput => ({ participants: { some: { userId } } });

/** The conversation if the caller takes part in it, else 404 (never 403: its existence is not revealed). */
async function participantRow(db: Tx | ReturnType<typeof getDb>, auth: AuthContext, id: string): Promise<ConversationRow> {
  const row = isUuid(id) ? await db.conversation.findFirst({ where: { id: id.toLowerCase(), ...isParticipant(auth.userId) }, select: conversationSelect }) : null;
  if (!row) throw notFound('Conversation not found');
  return row;
}

const userRooms = (row: { participants: Array<{ userId: string }> }) => row.participants.map((p) => rooms.user(p.userId));

/** Who a family member may start a conversation with: their linked patient's current care team, or an admin. */
async function familyCounterpart(auth: AuthContext, participantId: string) {
  const db = getDb();
  const link = await db.familyLink.findFirst({ where: { familyUserId: auth.userId, status: 'active' }, select: { patientId: true } });
  if (!link || !isUuid(participantId)) return null;
  const user = await db.user.findFirst({
    where: {
      id: participantId.toLowerCase(),
      accountStatus: 'active',
      OR: [{ role: { in: ['admin', 'super_admin'] } }, { role: { in: ['caretaker', 'nurse', 'doctor'] }, assignments: { some: { patientId: link.patientId, unassignedAt: null } } }],
    },
    select: personSelect,
  });
  return user ? { user, patientId: link.patientId } : null;
}

/* ───────────── Service ───────────── */

export const conversationsService = {
  async list(auth: AuthContext, q: z.output<typeof conversationListQuery>): Promise<{ items: Conversation[]; pagination: Pagination }> {
    const db = getDb();
    const search = q.search
      ? { OR: [{ participants: { some: { userId: { not: auth.userId }, user: { name: { contains: q.search, mode: 'insensitive' as const } } } } }, { patient: { name: { contains: q.search, mode: 'insensitive' as const } } }] }
      : {};
    const where: Prisma.ConversationWhereInput = { AND: [isParticipant(auth.userId), search] };
    const [rows, total] = await Promise.all([
      db.conversation.findMany({
        where,
        orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: conversationSelect,
      }),
      db.conversation.count({ where }),
    ]);
    return { items: rows.map((r) => toConversation(r, auth.userId)), pagination: pagination(q.page, q.limit, total) };
  },

  /**
   * Family only. Returns the existing conversation between the two (for the linked patient) or creates it.
   * Anyone outside the allowed set → 404. A transaction-scoped advisory lock stops two taps creating two.
   */
  async start(auth: AuthContext, participantId: string): Promise<{ conversation: Conversation; created: boolean }> {
    const counterpart = await familyCounterpart(auth, participantId);
    if (!counterpart) throw notFound('That person is not on your care team');
    const { user, patientId } = counterpart;
    const db = getDb();
    const pair = [auth.userId, user.id].sort().join(':');
    const { id, created } = await db.$transaction(async (tx) => {
      // $executeRaw: the function returns void, which $queryRaw cannot deserialize.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'conversation:' + pair}))`;
      const existing = await tx.conversation.findFirst({
        where: { patientId, AND: [isParticipant(auth.userId), isParticipant(user.id)], participants: { every: { userId: { in: [auth.userId, user.id] } } } },
        select: { id: true },
      });
      if (existing) return { id: existing.id, created: false };
      const row = await tx.conversation.create({
        data: { patientId, participants: { create: [{ userId: auth.userId }, { userId: user.id }] } },
        select: { id: true },
      });
      return { id: row.id, created: true };
    });
    // New room: sockets that are already connected join it now (others join on their next connect).
    if (created) joinUsersToRoom([auth.userId, user.id], rooms.conversation(id));
    const row = await db.conversation.findUniqueOrThrow({ where: { id }, select: conversationSelect });
    return { conversation: toConversation(row, auth.userId), created };
  },

  async messages(auth: AuthContext, id: string, q: z.output<typeof messageListQuery>): Promise<{ items: Message[]; pagination: Pagination }> {
    const db = getDb();
    const conv = await participantRow(db, auth, id);
    const where = { conversationId: conv.id };
    const [rows, total] = await Promise.all([
      db.message.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (q.page - 1) * q.limit, take: q.limit, select: messageSelect }),
      db.message.count({ where }),
    ]);
    return { items: await Promise.all(rows.map((r) => toMessage(r, conv.participants))), pagination: pagination(q.page, q.limit, total) };
  },

  async send(auth: AuthContext, id: string, input: SendInput): Promise<Message> {
    const db = getDb();
    await participantRow(db, auth, id);
    await sendLimiter.consume(auth.userId);
    const now = new Date();
    const messageId = await db.$transaction(async (tx) => {
      const conv = await participantRow(tx, auth, id);
      const uploads = [];
      for (const a of input.attachments) {
        uploads.push(await uploadClaims.require(tx, a.fileId, { ownerId: auth.userId, contexts: ['message_attachment'], field: 'attachments', errorKey: 'message.attachment' }));
      }
      if (uploads.length) await uploadClaims.attach(tx, uploads.map((u) => u.id), auth.userId);
      const msg = await tx.message.create({
        data: {
          conversationId: conv.id,
          senderId: auth.userId,
          body: input.body,
          createdAt: now,
          attachments: { create: uploads.map((u) => ({ uploadId: u.id })) },
        },
        select: messageSelect,
      });
      const preview = (input.body || uploads.map((u) => u.fileName).join(', ')).slice(0, 200);
      await tx.conversation.update({ where: { id: conv.id }, data: { lastMessageAt: now, lastMessagePreview: preview, lastMessageSenderId: auth.userId } });
      await tx.conversationParticipant.updateMany({ where: { conversationId: conv.id, userId: { not: auth.userId } }, data: { unreadCount: { increment: 1 } } });
      await tx.conversationParticipant.updateMany({ where: { conversationId: conv.id, userId: auth.userId }, data: { lastReadAt: now, unreadCount: 0 } });

      const readers = conv.participants.map((p) => (p.userId === auth.userId ? { userId: p.userId, lastReadAt: now } : p));
      const message = await toMessage(msg, readers);
      // The conversation room plus every participant's user room: one emit, so a socket in both gets it once,
      // and the first message of a new conversation reaches sockets that have not joined its room yet.
      await addEvent(tx, 'message:new', { to: [rooms.conversation(conv.id), ...userRooms(conv)], data: message, aggregate: { type: 'message', id: msg.id } });

      // At most one new_message notification per conversation per recipient while it stays unread.
      const recipients = await tx.user.findMany({
        where: { id: { in: conv.participants.filter((p) => p.userId !== auth.userId && p.unreadCount === 0).map((p) => p.userId) }, accountStatus: 'active' },
        select: { id: true, role: true, notificationPreferences: true },
      });
      for (const r of recipients) {
        if (!wantsPush(r.role, r.notificationPreferences, 'new_message')) continue;
        await notify(tx, {
          recipientId: r.id,
          type: 'new_message',
          title: `New message from ${msg.sender.name}`,
          body: preview.slice(0, 140),
          link: r.role === 'family' || r.role === 'admin' || r.role === 'super_admin' ? `/messages/${conv.id}` : `chat/${conv.id}`,
          metadata: { conversationId: conv.id, messageId: msg.id },
        });
      }
      return msg.id;
    });
    requestOutboxPublish();
    const conv = await participantRow(db, auth, id);
    const row = await db.message.findUniqueOrThrow({ where: { id: messageId }, select: messageSelect });
    return toMessage(row, conv.participants);
  },

  /** last_read_at = now, unread → 0, the conversation's new_message notifications read, message:read to the others. */
  async markRead(auth: AuthContext, id: string): Promise<void> {
    const db = getDb();
    const conv = await participantRow(db, auth, id);
    await db.$transaction(async (tx) => {
      const at = new Date();
      await tx.conversationParticipant.update({ where: { conversationId_userId: { conversationId: conv.id, userId: auth.userId } }, data: { lastReadAt: at, unreadCount: 0 } });
      await tx.notification.updateMany({ where: { recipientId: auth.userId, type: 'new_message', read: false, metadata: { path: ['conversationId'], equals: conv.id } }, data: { read: true, readAt: at } });
      await addEvent(tx, 'message:read', { to: [rooms.conversation(conv.id), ...userRooms(conv)], data: { conversationId: conv.id, userId: auth.userId }, aggregate: { type: 'conversation', id: conv.id } });
    });
    requestOutboxPublish();
  },

  /** For the socket gateway: may this user relay typing in this conversation? Returns their name if so. */
  async typingName(userId: string, conversationId: string): Promise<string | null> {
    if (!isUuid(conversationId)) return null;
    const row = await getDb().conversationParticipant.findUnique({ where: { conversationId_userId: { conversationId: conversationId.toLowerCase(), userId } }, select: { user: { select: { name: true } } } });
    return row?.user.name ?? null;
  },

  /** Conversation rooms a connecting socket joins. */
  async roomsOf(userId: string): Promise<string[]> {
    const rows = await getDb().conversationParticipant.findMany({ where: { userId }, select: { conversationId: true } });
    return rows.map((r) => rooms.conversation(r.conversationId));
  },
};

export type { ConversationRow, MessageRow };

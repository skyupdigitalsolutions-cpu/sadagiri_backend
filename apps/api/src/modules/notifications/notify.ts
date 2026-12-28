import { NOTIFICATION_CATEGORY, type Notification } from '@fc/contracts';
import type { Tx } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import type { NotificationType } from '../../generated/prisma/enums';
import { addEvent } from '../../infra/outbox/outbox';
import { rooms } from '../../realtime/rooms';

export interface NotificationRow {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  link: string | null;
  read: boolean;
  createdAt: Date;
}

export function toNotification(row: NotificationRow): Notification {
  return {
    _id: row.id,
    type: row.type,
    category: NOTIFICATION_CATEGORY[row.type],
    title: row.title,
    body: row.body,
    ...(row.link ? { link: row.link } : {}),
    read: row.read,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface NewNotification {
  recipientId: string;
  type: NotificationType;
  title: string;
  body: string;
  link?: string | null;
  metadata?: Prisma.InputJsonObject;
}

/**
 * Stores an in-app notification and queues `notification:new` for the recipient's sockets, in the caller's
 * transaction. Push (FCM) delivery is added with the notifications module.
 */
export async function notify(tx: Tx, n: NewNotification): Promise<void> {
  const row = await tx.notification.create({
    data: { recipientId: n.recipientId, type: n.type, title: n.title, body: n.body, link: n.link ?? null, metadata: n.metadata ?? {} },
    select: { id: true, type: true, title: true, body: true, link: true, read: true, createdAt: true },
  });
  await addEvent(tx, 'notification:new', { to: [rooms.user(n.recipientId)], data: toNotification(row), aggregate: { type: 'notification', id: row.id } });
}

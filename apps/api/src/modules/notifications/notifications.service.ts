import { NOTIFICATION_CATEGORY, NOTIFICATION_TYPES, type Notification, type NotificationCategory, type NotificationType, type Pagination } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { AuthContext } from '../../common/context';
import { notFound } from '../../common/errors';
import { pagination } from '../../common/http';
import { isUuid } from '../../common/schemas';
import type { Prisma } from '../../generated/prisma/client';
import type { NotificationListFilters } from './notifications.schemas';
import { toNotification } from './notify';

const notificationSelect = { id: true, type: true, title: true, body: true, link: true, read: true, createdAt: true } as const;

/** The types of a tab (category), from packages/contracts NOTIFICATION_CATEGORY. */
export const typesOf = (category: NotificationCategory): NotificationType[] => NOTIFICATION_TYPES.filter((t) => NOTIFICATION_CATEGORY[t] === category);

export const notificationsService = {
  /** The caller's own notifications, newest first unless sort=createdAt:asc. */
  async list(auth: AuthContext, f: NotificationListFilters): Promise<{ items: Notification[]; pagination: Pagination }> {
    const where: Prisma.NotificationWhereInput = {
      recipientId: auth.userId,
      ...(f.category ? { type: { in: typesOf(f.category) } } : {}),
      ...(f.read !== undefined ? { read: f.read } : {}),
    };
    const dir = f.sort === 'createdAt:asc' ? 'asc' : 'desc';
    const db = getDb();
    const [rows, total] = await Promise.all([
      db.notification.findMany({ where, orderBy: [{ createdAt: dir }, { id: dir }], skip: (f.page - 1) * f.limit, take: f.limit, select: notificationSelect }),
      db.notification.count({ where }),
    ]);
    return { items: rows.map(toNotification), pagination: pagination(f.page, f.limit, total) };
  },

  async unreadCount(auth: AuthContext): Promise<{ count: number }> {
    return { count: await getDb().notification.count({ where: { recipientId: auth.userId, read: false } }) };
  },

  /** Someone else's notification (or an unknown id) → 404. Marking a read one again is a no-op. */
  async markRead(auth: AuthContext, id: string): Promise<null> {
    if (!isUuid(id)) throw notFound();
    const db = getDb();
    const done = await db.notification.updateMany({ where: { id, recipientId: auth.userId, read: false }, data: { read: true, readAt: new Date() } });
    if (!done.count && !(await db.notification.count({ where: { id, recipientId: auth.userId } }))) throw notFound();
    return null;
  },

  async markAllRead(auth: AuthContext): Promise<null> {
    await getDb().notification.updateMany({ where: { recipientId: auth.userId, read: false }, data: { read: true, readAt: new Date() } });
    return null;
  },
};

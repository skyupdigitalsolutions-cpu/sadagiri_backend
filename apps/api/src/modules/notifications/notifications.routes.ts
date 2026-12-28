import type { ContractRouter } from '../../common/contract-router';
import { notificationsController as c } from './notifications.controller';

/** /notifications. Fixed paths before /:id. */
export function registerNotificationRoutes(api: ContractRouter): void {
  api
    .get('/notifications', c.list)
    .get('/notifications/unread-count', c.unreadCount)
    .put('/notifications/mark-all-read', c.markAllRead)
    .put('/notifications/:id/read', c.markRead);
}

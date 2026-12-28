import { z } from 'zod';
import { NOTIFICATION_CATEGORIES } from '@fc/contracts';
import { allOr, pageQueryShape } from '../../common/schemas';

/** GET /notifications: category (NOTIFICATION_CATEGORY of the type), read=true|false, sort createdAt:asc|desc, page. */
export const notificationListQuery = z.object({
  page: pageQueryShape.page,
  limit: pageQueryShape.limit,
  sort: pageQueryShape.sort,
  category: allOr(NOTIFICATION_CATEGORIES),
  read: z
    .enum(['true', 'false', 'all', ''])
    .optional()
    .transform((v) => (v === 'true' ? true : v === 'false' ? false : undefined)),
});
export type NotificationListFilters = z.output<typeof notificationListQuery>;

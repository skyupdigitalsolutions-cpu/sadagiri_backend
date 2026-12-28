import { ADMIN_ROLES, URGENT_PUSH_TYPES, pushChannel, type FamilyNotificationPreferences, type NotificationPreferences, type NotificationType, type PushChannel, type UserRole } from '@fc/contracts';
import { getDb } from '../../config/database';
import { env, parseServiceAccount } from '../../config/env';
import { logger } from '../../common/logger';
import { registerJob } from '../../jobs/queue';
import { createFcmProvider } from './fcm';
import { DEFAULT_ADMIN_PREFERENCES, DEFAULT_FAMILY_PREFERENCES, readPreferences } from '../../modules/users/preferences';

/**
 * Push notifications. Every in-app notification is pushed to the recipient's registered devices
 * (device_tokens) after its transaction commits: the outbox publisher queues `push.send` when it emits
 * `notification:new`. The recipient's notification preferences decide whether a type is pushed.
 */
export interface PushMessage {
  title: string;
  body: string;
  /** App link (Notification.link), opened when the notification is tapped. */
  link: string | null;
  notificationId: string;
  type: NotificationType;
  /** Android channel on the recipient's app (contracts: pushChannel). */
  androidChannel: PushChannel;
  /** Deliver at once (FCM high priority / APNs 10): emergencies, alerts, messages, reminders. */
  urgent: boolean;
}
export interface PushTarget {
  token: string;
  platform: string;
}
export interface PushProvider {
  /** Returns the tokens the provider reported as no longer valid (removed from device_tokens). */
  send(targets: readonly PushTarget[], message: PushMessage): Promise<{ invalidTokens: string[] }>;
}

/** Development: written to the API log (no device receives anything). */
const consoleProvider: PushProvider = {
  async send(targets, message) {
    logger.info({ devices: targets.length, type: message.type, link: message.link, channel: message.androidChannel }, `[DEV PUSH] ${message.title}`);
    return { invalidTokens: [] };
  },
};

let provider: PushProvider | undefined;
function getProvider(): PushProvider {
  if (!provider) {
    // env.ts has checked the service account when PUSH_PROVIDER=fcm.
    const account = env.PUSH_PROVIDER === 'fcm' ? parseServiceAccount(env.FCM_SERVICE_ACCOUNT_JSON) : null;
    provider = account ? createFcmProvider(account) : consoleProvider;
  }
  return provider;
}
/** Tests swap in a recording provider. */
export function setPushProvider(next: PushProvider | undefined): void {
  provider = next;
}

type AdminKey = keyof NotificationPreferences;
type FamilyKey = keyof FamilyNotificationPreferences;
const ADMIN_PREF: Partial<Record<NotificationType, AdminKey>> = {
  care_update_submitted: 'newSubmissions',
  prescription_submitted: 'prescriptions',
  registration_pending: 'registrations',
  visit_missed: 'missedVisits',
  // emergency_reported is not here on purpose: emergencies are pushed whatever the preferences (ADR 0011).
  concern_raised: 'criticalAlerts',
  new_message: 'messages',
};
const FAMILY_PREF: Partial<Record<NotificationType, FamilyKey>> = {
  care_update_approved: 'careUpdates',
  visit_scheduled: 'visitReminders',
  visit_reminder: 'visitReminders',
  visit_started: 'visitReminders',
  visit_completed: 'visitReminders',
  visit_cancelled: 'visitReminders',
  schedule_changed: 'visitReminders',
  prescription_approved: 'prescriptions',
  record_published: 'prescriptions',
  new_message: 'messages',
};

/** Whether the recipient wants this type pushed. Care team accounts have no push preferences (always on). */
export function wantsPush(role: UserRole, stored: unknown, type: NotificationType): boolean {
  if ((ADMIN_ROLES as readonly string[]).includes(role)) {
    const key = ADMIN_PREF[type];
    return key ? readPreferences(stored, DEFAULT_ADMIN_PREFERENCES)[key] : true;
  }
  if (role === 'family') {
    const key = FAMILY_PREF[type];
    return key ? readPreferences(stored, DEFAULT_FAMILY_PREFERENCES)[key] : true;
  }
  return true;
}

export async function sendPush(notificationId: string): Promise<{ sent: number; skipped?: string }> {
  const db = getDb();
  const n = await db.notification.findUnique({
    where: { id: notificationId },
    select: {
      id: true,
      type: true,
      title: true,
      body: true,
      link: true,
      read: true,
      channelPush: true,
      recipient: { select: { role: true, notificationPreferences: true, accountStatus: true, deviceTokens: { select: { token: true, platform: true } } } },
    },
  });
  if (!n) return { sent: 0, skipped: 'gone' };
  if (!n.channelPush || n.read) return { sent: 0, skipped: 'channel' };
  if (n.recipient.accountStatus !== 'active') return { sent: 0, skipped: 'inactive' };
  if (!wantsPush(n.recipient.role, n.recipient.notificationPreferences, n.type)) return { sent: 0, skipped: 'preference' };
  const targets = n.recipient.deviceTokens;
  if (!targets.length) return { sent: 0, skipped: 'no devices' };
  const { invalidTokens } = await getProvider().send(targets, {
    title: n.title,
    body: n.body,
    link: n.link,
    notificationId: n.id,
    type: n.type,
    androidChannel: pushChannel(n.recipient.role, n.type),
    urgent: URGENT_PUSH_TYPES.includes(n.type),
  });
  if (invalidTokens.length) await db.deviceToken.deleteMany({ where: { token: { in: invalidTokens } } });
  return { sent: targets.length - invalidTokens.length };
}

registerJob('push.send', async ({ notificationIds }) => {
  // One after another, in order; one failing push does not stop the rest.
  for (const id of notificationIds) {
    try {
      await sendPush(id);
    } catch (err) {
      logger.warn({ err, notificationId: id }, 'push failed');
    }
  }
});

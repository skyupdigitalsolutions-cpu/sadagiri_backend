import type { NotificationType, UserRole } from './enums';

/**
 * Android notification channels. Each mobile app creates its channels at sign-in (src/shell/push.ts);
 * the API puts the matching channel id on every push, so importance and the user's per-channel settings
 * apply. Emergencies use `alerts`, which care-mobile creates with maximum importance.
 */
export const STAFF_PUSH_CHANNELS = ['alerts', 'visits', 'approvals', 'messages'] as const;
export const FAMILY_PUSH_CHANNELS = ['care_updates', 'visits', 'prescriptions', 'messages', 'account'] as const;
export type StaffPushChannel = (typeof STAFF_PUSH_CHANNELS)[number];
export type FamilyPushChannel = (typeof FAMILY_PUSH_CHANNELS)[number];
export type PushChannel = StaffPushChannel | FamilyPushChannel;

const STAFF_CHANNEL: Record<NotificationType, StaffPushChannel> = {
  emergency_reported: 'alerts',
  emergency_assigned: 'alerts',
  concern_raised: 'alerts',
  concern_resolved: 'alerts',
  visit_missed: 'alerts',
  visit_scheduled: 'visits',
  visit_reminder: 'visits',
  visit_started: 'visits',
  visit_completed: 'visits',
  visit_cancelled: 'visits',
  schedule_changed: 'visits',
  care_update_submitted: 'approvals',
  care_update_approved: 'approvals',
  care_update_rejected: 'approvals',
  prescription_submitted: 'approvals',
  prescription_approved: 'approvals',
  prescription_rejected: 'approvals',
  record_published: 'approvals',
  registration_pending: 'approvals',
  account_approved: 'approvals',
  account_rejected: 'approvals',
  access_removed: 'approvals',
  new_message: 'messages',
};

const FAMILY_CHANNEL: Record<NotificationType, FamilyPushChannel> = {
  care_update_submitted: 'care_updates',
  care_update_approved: 'care_updates',
  care_update_rejected: 'care_updates',
  concern_raised: 'care_updates',
  concern_resolved: 'care_updates',
  emergency_reported: 'care_updates',
  emergency_assigned: 'care_updates',
  visit_scheduled: 'visits',
  visit_reminder: 'visits',
  visit_started: 'visits',
  visit_completed: 'visits',
  visit_cancelled: 'visits',
  visit_missed: 'visits',
  schedule_changed: 'visits',
  prescription_submitted: 'prescriptions',
  prescription_approved: 'prescriptions',
  prescription_rejected: 'prescriptions',
  record_published: 'prescriptions',
  new_message: 'messages',
  registration_pending: 'account',
  account_approved: 'account',
  account_rejected: 'account',
  access_removed: 'account',
};

/** Types that must arrive at once (FCM high priority, APNs priority 10). */
export const URGENT_PUSH_TYPES: readonly NotificationType[] = ['emergency_reported', 'emergency_assigned', 'concern_raised', 'visit_missed', 'new_message', 'visit_reminder'];

/** The channel a notification goes to on the recipient's app: family → family-mobile; everyone else → care-mobile's channels. */
export function pushChannel(role: UserRole, type: NotificationType): PushChannel {
  return role === 'family' ? FAMILY_CHANNEL[type] : STAFF_CHANNEL[type];
}

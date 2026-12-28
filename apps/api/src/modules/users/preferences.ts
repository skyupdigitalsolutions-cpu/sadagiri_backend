import { z } from 'zod';
import type { FamilyNotificationPreferences, NotificationPreferences } from '@fc/contracts';

/** Stored in users.notification_preferences (JSON); missing fields fall back to these. */
export const DEFAULT_FAMILY_PREFERENCES: FamilyNotificationPreferences = {
  careUpdates: true,
  visitReminders: true,
  prescriptions: true,
  messages: true,
  email: false,
};

export const DEFAULT_ADMIN_PREFERENCES: NotificationPreferences = {
  newSubmissions: true,
  criticalAlerts: true,
  missedVisits: true,
  registrations: true,
  prescriptions: true,
  messages: true,
  dailyDigestEmail: false,
};

const flag = z.boolean();

/** PUT bodies: every field, booleans only, nothing else (strict). */
export const familyPreferencesBody = z.strictObject({
  careUpdates: flag,
  visitReminders: flag,
  prescriptions: flag,
  messages: flag,
  email: flag,
});
export const adminPreferencesBody = z.strictObject({
  newSubmissions: flag,
  criticalAlerts: flag,
  missedVisits: flag,
  registrations: flag,
  prescriptions: flag,
  messages: flag,
  dailyDigestEmail: flag,
});

/** Stored JSON merged over the defaults; only known boolean fields survive. */
export function readPreferences<T extends object>(stored: unknown, defaults: T): T {
  const value = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  const out: Record<string, boolean> = {};
  for (const [k, d] of Object.entries(defaults)) out[k] = typeof value[k] === 'boolean' ? (value[k] as boolean) : (d as boolean);
  return out as T;
}

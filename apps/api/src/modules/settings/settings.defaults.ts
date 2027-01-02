import type { AppConfig, SystemSettings } from '@fc/contracts';

/**
 * Defaults for the settings rows, with no other imports: the production seed (prisma/seed/seed-prod.ts) uses
 * them without loading the app's env or database client.
 */
export const SYSTEM_DEFAULTS: SystemSettings = {
  checkInRadiusMeters: 150,
  approvalSlaHours: 4,
  sessionTimeoutMinutes: 30,
  visitReminderMinutes: 60,
  missedVisitGraceMinutes: 30,
  smsEnabled: true,
  whatsappEnabled: false,
  emailEnabled: true,
  loginLocationEnabled: true,
  loginRadiusMeters: 100,
};

export type StoredAppSettings = Omit<AppConfig, 'checkIn'> & { checkIn: { gpsEnabled: boolean } };
export const APP_DEFAULTS: StoredAppSettings = {
  minVersion: '1.0.0',
  latestVersion: '1.0.0',
  checkIn: { gpsEnabled: true },
  contacts: { adminDesk: '', helpline: '', emergency: '108' },
};

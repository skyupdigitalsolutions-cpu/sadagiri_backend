import { z } from 'zod';
import { LOGIN_LOCATION, type AppConfig, type SystemSettings } from '@fc/contracts';
import { APP_DEFAULTS, SYSTEM_DEFAULTS, type StoredAppSettings } from './settings.defaults';
import { getDb } from '../../config/database';
import { logger } from '../../common/logger';

/**
 * Key/value settings (table `settings`): "system" → SystemSettings, "app" → AppConfig without the check-in
 * radius, which has one home: system.checkInRadiusMeters (also used by visit check-in).
 * Rows are created by the seed; these defaults apply while a row (or a field) is missing.
 */
export { APP_DEFAULTS, SYSTEM_DEFAULTS, type StoredAppSettings } from './settings.defaults';

const semver = z.string().regex(/^\d+\.\d+\.\d+$/);
const systemSchema = z.object({
  checkInRadiusMeters: z.number().int().min(10).max(5000),
  approvalSlaHours: z.number().int().min(1).max(168),
  sessionTimeoutMinutes: z.number().int().min(5).max(1440),
  visitReminderMinutes: z.number().int().min(0).max(1440),
  missedVisitGraceMinutes: z.number().int().min(0).max(1440),
  smsEnabled: z.boolean(),
  whatsappEnabled: z.boolean(),
  emailEnabled: z.boolean(),
  loginLocationEnabled: z.boolean(),
  loginRadiusMeters: z.number().int().min(LOGIN_LOCATION.minRadiusMeters).max(LOGIN_LOCATION.maxRadiusMeters),
});
const appSchema = z.object({
  minVersion: semver,
  latestVersion: semver,
  checkIn: z.object({ gpsEnabled: z.boolean() }),
  contacts: z.object({ adminDesk: z.string(), helpline: z.string(), emergency: z.string() }),
});

/** Stored value merged over the defaults field by field; a malformed row falls back to the defaults (and is logged). */
function merge<T extends object>(key: string, stored: unknown, defaults: T, schema: z.ZodType<T>): T {
  if (stored === undefined || stored === null) return defaults;
  const base = defaults as Record<string, unknown>;
  const value = stored as Record<string, unknown>;
  const candidate = Object.fromEntries(
    Object.keys(base).map((k) => {
      const d = base[k];
      const v = value[k];
      return [k, d && typeof d === 'object' && v && typeof v === 'object' ? { ...d, ...v } : (v ?? d)];
    }),
  );
  const parsed = schema.safeParse(candidate);
  if (parsed.success) return parsed.data;
  logger.error({ key, issues: parsed.error.issues }, 'settings row is malformed; using defaults');
  return defaults;
}

const CACHE_MS = 30_000;
let cache: { at: number; system: SystemSettings; app: StoredAppSettings } | undefined;

async function load() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  const rows = await getDb().setting.findMany({ where: { key: { in: ['system', 'app'] } } });
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  cache = {
    at: Date.now(),
    system: merge('system', byKey.get('system'), SYSTEM_DEFAULTS, systemSchema),
    app: merge('app', byKey.get('app'), APP_DEFAULTS, appSchema),
  };
  return cache;
}

export const settingsService = {
  async system(): Promise<SystemSettings> {
    return (await load()).system;
  },

  async appConfig(): Promise<AppConfig> {
    const { app, system } = await load();
    return { ...app, checkIn: { gpsEnabled: app.checkIn.gpsEnabled, radiusMeters: system.checkInRadiusMeters } };
  },

  /** Call after writing settings, so this process serves the new values at once (others within 30 s). */
  invalidate(): void {
    cache = undefined;
  },
};

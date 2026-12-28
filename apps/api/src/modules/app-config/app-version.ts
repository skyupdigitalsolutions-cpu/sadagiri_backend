import type { RequestHandler } from 'express';
import { AppError } from '../../common/errors';
import { logger } from '../../common/logger';
import { settingsService } from '../settings/settings.service';

/** "1.4.2" → [1, 4, 2]; null when not a plain x.y.z version. */
function parseVersion(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function isBelow(version: string, minimum: string): boolean {
  const a = parseVersion(version);
  const b = parseVersion(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

/**
 * Mobile apps send `X-App-Version`. Below AppConfig.minVersion → 426 APP_UPDATE_REQUIRED (docs/api/README.md).
 * GET /app/config stays reachable so an outdated app can still read the versions and contacts.
 * Web clients send no header and are never blocked; a settings read failure never blocks anyone.
 */
export const appVersionGate: RequestHandler = async (req, _res, next) => {
  const version = req.get('x-app-version');
  if (!version || (req.method === 'GET' && req.path === '/app/config')) return next();

  let minVersion: string;
  try {
    minVersion = (await settingsService.appConfig()).minVersion;
  } catch (err) {
    logger.warn({ err }, 'app version check skipped: settings unavailable');
    return next();
  }
  if (isBelow(version, minVersion)) {
    throw new AppError('APP_UPDATE_REQUIRED', 'A new version of the app is available. Please update to continue', { details: { minVersion } });
  }
  next();
};

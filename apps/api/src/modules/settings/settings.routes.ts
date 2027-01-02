import type { RequestHandler } from 'express';
import { z } from 'zod';
import { LOGIN_LOCATION, type SystemSettings } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import { writeAudit } from '../../common/audit';
import { authOf, metaOf, type AuthContext, type RequestMeta } from '../../common/context';
import type { ContractRouter } from '../../common/contract-router';
import { sendData } from '../../common/http';
import { parse } from '../../common/validation';
import { settingsService } from './settings.service';

const range = (min: number, max: number) => z.number({ message: 'settings.range' }).int('settings.range').min(min, 'settings.range').max(max, 'settings.range');
const flag = z.boolean({ message: 'VALIDATION_ERROR' });

/** PUT body: every field, the ranges admin-web's settings form offers, nothing else. */
export const systemSettingsBody = z.strictObject({
  checkInRadiusMeters: range(50, 1000),
  missedVisitGraceMinutes: range(10, 120),
  visitReminderMinutes: range(15, 240),
  approvalSlaHours: range(1, 48),
  sessionTimeoutMinutes: range(5, 120),
  smsEnabled: flag,
  whatsappEnabled: flag,
  emailEnabled: flag,
  loginLocationEnabled: flag,
  loginRadiusMeters: range(LOGIN_LOCATION.minRadiusMeters, LOGIN_LOCATION.maxRadiusMeters),
});

export const systemSettingsService = {
  get: (): Promise<SystemSettings> => settingsService.system(),

  /**
   * Saves `settings.system`, audits before → after (changed fields only), then drops this process's settings
   * cache so check-in (and GET /app/config's radius) use the new values at once; other processes within 30 s.
   */
  async save(auth: AuthContext, input: SystemSettings, meta: RequestMeta): Promise<SystemSettings> {
    const before = await settingsService.system();
    const changed = (Object.keys(input) as Array<keyof SystemSettings>).filter((k) => input[k] !== before[k]);
    await getDb().$transaction(async (tx) => {
      const value = input as unknown as Prisma.InputJsonObject;
      await tx.setting.upsert({ where: { key: 'system' }, create: { key: 'system', value, updatedById: auth.userId }, update: { value, updatedById: auth.userId } });
      await writeAudit(
        tx,
        {
          action: 'update',
          resource: 'settings',
          resourceId: 'system',
          resourceLabel: 'System settings',
          performedById: auth.userId,
          changes: { before: Object.fromEntries(changed.map((k) => [k, before[k]])), after: Object.fromEntries(changed.map((k) => [k, input[k]])) },
        },
        meta,
      );
    });
    settingsService.invalidate();
    return settingsService.system();
  },
};

const get: RequestHandler = async (_req, res) => sendData(res, await systemSettingsService.get());
const put: RequestHandler = async (req, res) => sendData(res, await systemSettingsService.save(authOf(req), parse(systemSettingsBody, req.body), metaOf(req)));

export function registerSettingsRoutes(api: ContractRouter): void {
  api.get('/settings/system', get).put('/settings/system', put);
}

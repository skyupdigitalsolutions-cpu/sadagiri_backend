import type { RequestHandler } from 'express';
import type { ContractRouter } from '../../common/contract-router';
import { sendData } from '../../common/http';
import { settingsService } from '../settings/settings.service';

const getConfig: RequestHandler = async (_req, res) => {
  // Small and public; apps may cache it briefly.
  res.setHeader('Cache-Control', 'public, max-age=60');
  sendData(res, await settingsService.appConfig());
};

export function registerAppConfigRoutes(api: ContractRouter): void {
  api.get('/app/config', getConfig);
}

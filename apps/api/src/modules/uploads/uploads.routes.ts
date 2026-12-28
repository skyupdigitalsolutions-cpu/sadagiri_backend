import type { ContractRouter } from '../../common/contract-router';
import { parseMultipart, uploadRateLimit, uploadsController as c } from './uploads.controller';

/** POST /uploads: access ['public', 'any'] → optional sign-in (ContractRouter), then the per-context rules. */
export function registerUploadRoutes(api: ContractRouter): void {
  api.post('/uploads', uploadRateLimit, parseMultipart, c.create);
}

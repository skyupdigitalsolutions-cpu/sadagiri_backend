import type { ContractRouter } from '../../common/contract-router';
import { prescriptionsController as c } from './prescriptions.controller';

/** /prescriptions. /mine before /:id. */
export function registerPrescriptionRoutes(api: ContractRouter): void {
  api
    .get('/prescriptions', c.list)
    .post('/prescriptions', c.create)
    .get('/prescriptions/mine', c.mine)
    .put('/prescriptions/:id', c.resubmit)
    .post('/prescriptions/:id/approve', c.approve)
    .post('/prescriptions/:id/reject', c.reject)
    .get('/prescriptions/:id/download', c.download);
}

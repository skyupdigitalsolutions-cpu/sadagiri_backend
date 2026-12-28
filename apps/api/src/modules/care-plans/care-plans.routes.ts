import type { ContractRouter } from '../../common/contract-router';
import { carePlansController as c } from './care-plans.controller';

export function registerCarePlanRoutes(api: ContractRouter): void {
  api
    .get('/care-plans', c.list)
    .post('/care-plans', c.create)
    .get('/care-plans/:id', c.get)
    .put('/care-plans/:id', c.update)
    .post('/care-plans/:id/clone', c.clone);
}

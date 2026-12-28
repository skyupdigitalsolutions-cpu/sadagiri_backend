import type { ContractRouter } from '../../common/contract-router';
import { careUpdatesController as c } from './care-updates.controller';

/** /care-updates. Fixed paths (counts, mine, mine/counts) before /:id. */
export function registerCareUpdateRoutes(api: ContractRouter): void {
  api
    .get('/care-updates', c.list)
    .post('/care-updates', c.submit)
    .get('/care-updates/counts', c.counts)
    .get('/care-updates/mine', c.mine)
    .get('/care-updates/mine/counts', c.mineCounts)
    .get('/care-updates/:id', c.detail)
    .put('/care-updates/:id', c.resubmit)
    .post('/care-updates/:id/approve', c.approve)
    .post('/care-updates/:id/reject', c.reject)
    .get('/care-updates/:id/history', c.history);
}

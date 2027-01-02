import type { ContractRouter } from '../../common/contract-router';
import { careUpdatesController as c } from './care-updates.controller';

/** /care-updates. Fixed paths (task, counts, mine, mine/counts) before /:id. */
export function registerCareUpdateRoutes(api: ContractRouter): void {
  api
    .get('/care-updates', c.list)
    .post('/care-updates', c.submit)
    .post('/care-updates/task', c.submitTask)
    .get('/care-updates/counts', c.counts)
    .get('/care-updates/mine', c.mine)
    .get('/care-updates/mine/counts', c.mineCounts)
    .get('/care-updates/:id', c.detail)
    .put('/care-updates/:id', c.resubmit)
    .put('/care-updates/:id/task', c.resubmitTask)
    .post('/care-updates/:id/withdraw', c.withdraw)
    .post('/care-updates/:id/approve', c.approve)
    .post('/care-updates/:id/reject', c.reject)
    .get('/care-updates/:id/history', c.history);
}

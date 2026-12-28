import type { ContractRouter } from '../../common/contract-router';
import { visitsController as c } from './visits.controller';

/** /visits. Fixed paths (calendar, check-overlap, live) before /:id. */
export function registerVisitRoutes(api: ContractRouter): void {
  api
    .get('/visits/calendar', c.calendar)
    .get('/visits/check-overlap', c.checkOverlap)
    .get('/visits/live', c.live)
    .get('/visits', c.list)
    .post('/visits', c.create)
    .get('/visits/:id', c.get)
    .put('/visits/:id/cancel', c.cancel)
    .post('/visits/:id/check-in', c.checkIn)
    .post('/visits/:id/check-out', c.checkOut);
}

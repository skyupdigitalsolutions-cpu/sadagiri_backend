import type { ContractRouter } from '../../common/contract-router';
import { caretakersController as c } from './caretakers.controller';

/** /caretakers (care team: caretakers, nurses, doctors) and the staff picker. Fixed paths before /:id. */
export function registerCaretakerRoutes(api: ContractRouter): void {
  api
    .get('/caretakers/check-mobile', c.checkMobile)
    .get('/caretakers', c.list)
    .post('/caretakers', c.create)
    .get('/caretakers/:id', c.get)
    .get('/caretakers/:id/documents/:kind', c.document)
    .post('/caretakers/:id/approve', c.approve)
    .post('/caretakers/:id/reject', c.reject)
    .put('/caretakers/:id/deactivate', c.deactivate)
    .put('/caretakers/:id/reactivate', c.reactivate)
    .get('/staff/lookup', c.lookup);
}

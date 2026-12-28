import type { ContractRouter } from '../../common/contract-router';
import { registerPatientSearchRoute } from './patient-search';
import { patientsController as c } from './patients.controller';

/** /patients. Fixed paths first: Express would otherwise match them as /patients/:id. */
export function registerPatientRoutes(api: ContractRouter): void {
  api
    .get('/patients/check-mobile', c.checkMobile)
    .get('/patients/check-duplicate', c.checkDuplicate)
    .get('/patients/lookup', c.lookup)
    .get('/patients/assigned', c.assigned);
  registerPatientSearchRoute(api);
  api
    .get('/patients', c.list)
    .post('/patients', c.create)
    .get('/patients/:id', c.get)
    .put('/patients/:id', c.update)
    .get('/patients/:id/vitals', c.vitals)
    .get('/patients/:id/visits', c.visits)
    .get('/patients/:id/care-team', c.careTeam);
}

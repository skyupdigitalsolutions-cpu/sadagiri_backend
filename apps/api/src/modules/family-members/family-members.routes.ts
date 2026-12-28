import type { ContractRouter } from '../../common/contract-router';
import { familyMembersController as c } from './family-members.controller';

/** /family-members (admin). Fixed paths before /:id. */
export function registerFamilyMemberRoutes(api: ContractRouter): void {
  api
    .get('/family-members/check-mobile', c.checkMobile)
    .get('/family-members', c.list)
    .post('/family-members', c.create)
    .post('/family-members/:id/approve', c.approve)
    .post('/family-members/:id/reject', c.reject)
    .put('/family-members/:id/deactivate', c.deactivate)
    .put('/family-members/:id/reactivate', c.reactivate)
    .delete('/family-members/:id/unlink', c.unlink);
}

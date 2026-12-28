import type { ContractRouter } from '../../common/contract-router';
import { usersController as c } from './users.controller';

/** /users/me (PUT /users/me/change-password lives with auth). */
export function registerUserRoutes(api: ContractRouter): void {
  api
    .get('/users/me', c.me)
    .put('/users/me', c.updateMe)
    .post('/users/me/change-requests', c.requestChange)
    .get('/users/me/notification-preferences', c.preferences)
    .put('/users/me/notification-preferences', c.savePreferences)
    .post('/users/me/fcm-token', c.registerDevice)
    .delete('/users/me/fcm-token/:token', c.unregisterDevice);
}

import type { ContractRouter } from '../../common/contract-router';
import { authController as c } from './auth.controller';

/** Auth endpoints (access is applied from the contract registry by ContractRouter). */
export function registerAuthRoutes(api: ContractRouter): void {
  api
    .post('/auth/login', c.login)
    .post('/auth/refresh-token', c.refresh)
    .post('/auth/logout', c.logout)
    .post('/auth/forgot-password', c.forgotPassword)
    .post('/auth/verify-otp', c.verifyOtp)
    .post('/auth/reset-password', c.resetPassword)
    .put('/users/me/change-password', c.changePassword);
}

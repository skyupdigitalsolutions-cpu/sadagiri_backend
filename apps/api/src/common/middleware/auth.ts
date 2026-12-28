import type { RequestHandler } from 'express';
import { ADMIN_ROLES, STAFF_ROLES } from '@fc/contracts';
import type { Access } from '@fc/contracts/endpoints';
import type { UserRole } from '@fc/contracts';
import { AppError, forbidden, unauthorized } from '../errors';
import { verifyAccessToken } from '../../modules/auth/tokens';
import { revocationOf } from '../../modules/auth/session-revocation';

/** `Authorization: Bearer <access token>` → `req.auth`. 401 when missing, invalid, expired or revoked. */
export const authenticate: RequestHandler = async (req, _res, next) => {
  const header = req.get('authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match?.[1]) throw unauthorized();

  const claims = await verifyAccessToken(match[1]);
  const revoked = await revocationOf(claims.sessionId);
  if (revoked === 'deactivated') throw new AppError('ACCOUNT_DEACTIVATED', 'Your account has been deactivated');
  if (revoked === 'access_revoked') throw new AppError('ACCESS_REVOKED', 'Your access to this patient was removed');
  if (revoked) throw unauthorized('Session has ended');

  req.auth = { userId: claims.userId, role: claims.role, sessionId: claims.sessionId };
  next();
};

/**
 * For endpoints open to everyone that also serve signed-in callers (e.g. POST /uploads): no Authorization
 * header → anonymous; a header that is present must be valid (401 otherwise, so the apps refresh as usual).
 */
export const optionalAuthenticate: RequestHandler = async (req, res, next) => {
  if (!req.get('authorization')) return next();
  return authenticate(req, res, next);
};

/** Does `role` satisfy one of the registry's access entries? (`admin` includes super_admin; `staff` = caretaker, nurse, doctor.) */
export function roleAllowed(role: UserRole, access: readonly Access[]): boolean {
  return access.some((a) => {
    switch (a) {
      case 'public':
      case 'any':
        return true;
      case 'admin':
        return ADMIN_ROLES.includes(role);
      case 'staff':
        return (STAFF_ROLES as readonly string[]).includes(role);
      case 'super_admin':
      case 'doctor':
      case 'family':
        return role === a;
    }
  });
}

/** Deny by default: 403 FORBIDDEN when the caller's role is not in the endpoint's `access`. */
export function authorize(access: readonly Access[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) throw unauthorized();
    if (!roleAllowed(req.auth.role, access)) throw forbidden();
    next();
  };
}

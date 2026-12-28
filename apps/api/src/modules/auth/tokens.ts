import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify, errors as joseErrors } from 'jose';
import { USER_ROLES, type UserRole } from '@fc/contracts';
import { env } from '../../config/env';
import { AppError } from '../../common/errors';
import { randomToken, sha256Hex } from '../../common/utils/crypto';

const ISSUER = 'fc-api';
const AUDIENCE = 'fc-apps';
const accessKey = new TextEncoder().encode(env.JWT_ACCESS_SECRET);
const resetKey = new TextEncoder().encode(env.JWT_RESET_SECRET);

export const ACCESS_TTL_SECONDS = env.JWT_ACCESS_TTL_SECONDS;
export const RESET_TTL_SECONDS = 300;

/* ---------- Access token (JWT, 15 min) ---------- */

export interface AccessClaims {
  userId: string;
  role: UserRole;
  sessionId: string;
}

export async function signAccessToken(c: AccessClaims): Promise<string> {
  return new SignJWT({ role: c.role, sid: c.sessionId })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(c.userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setJti(randomUUID())
    .setExpirationTime(`${ACCESS_TTL_SECONDS}s`)
    .sign(accessKey);
}

/** Throws 401 UNAUTHORIZED for anything but a valid, unexpired token. */
export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  try {
    const { payload } = await jwtVerify(token, accessKey, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'] });
    const role = payload.role;
    const sid = payload.sid;
    if (!payload.sub || typeof sid !== 'string' || typeof role !== 'string' || !(USER_ROLES as readonly string[]).includes(role)) {
      throw new AppError('UNAUTHORIZED', 'Invalid access token');
    }
    return { userId: payload.sub, role: role as UserRole, sessionId: sid };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const expired = err instanceof joseErrors.JWTExpired;
    throw new AppError('UNAUTHORIZED', expired ? 'Access token expired' : 'Invalid access token');
  }
}

/* ---------- Refresh token (opaque, rotated, stored as SHA-256 in sessions) ---------- */

/**
 * Format `<sessionId>.<random>`. The session id lets the server recognise an old token of a live session:
 * a token whose session exists but whose hash no longer matches was already rotated, so it is a reuse.
 */
export function newRefreshToken(sessionId: string): { token: string; hash: string } {
  const token = `${sessionId}.${randomToken(32)}`;
  return { token, hash: sha256Hex(token) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseRefreshToken(token: string): { sessionId: string; hash: string } | null {
  const dot = token.indexOf('.');
  if (dot <= 0 || token.length > 200) return null;
  const sessionId = token.slice(0, dot);
  if (!UUID.test(sessionId)) return null;
  return { sessionId, hash: sha256Hex(token) };
}

/* ---------- Password-reset token (JWT, 5 min, single use) ---------- */

export interface ResetClaims {
  userId: string;
  jti: string;
}

export async function signResetToken(userId: string): Promise<string> {
  return new SignJWT({ purpose: 'password_reset' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(`${AUDIENCE}:reset`)
    .setIssuedAt()
    .setJti(randomUUID())
    .setExpirationTime(`${RESET_TTL_SECONDS}s`)
    .sign(resetKey);
}

/** Expired, tampered or wrong-purpose tokens → OTP_EXPIRED (the user starts the reset again). */
export async function verifyResetToken(token: string): Promise<ResetClaims> {
  try {
    const { payload } = await jwtVerify(token, resetKey, { issuer: ISSUER, audience: `${AUDIENCE}:reset`, algorithms: ['HS256'] });
    if (payload.purpose !== 'password_reset' || !payload.sub || !payload.jti) throw new Error('bad claims');
    return { userId: payload.sub, jti: payload.jti };
  } catch {
    throw new AppError('OTP_EXPIRED', 'This reset link has expired. Please request a new code');
  }
}

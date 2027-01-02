import { randomUUID } from 'node:crypto';
import type {
  ForgotPasswordResponse,
  LoginRequest,
  LoginResponse,
  RefreshRequest,
  RefreshResponse,
  SessionUser,
  UserRole,
  VerifyOtpResponse,
} from '@fc/contracts';
import { getDb } from '../../config/database';
import { env } from '../../config/env';
import { AppError, unauthorized } from '../../common/errors';
import { logger } from '../../common/logger';
import { writeAudit } from '../../common/audit';
import { createLimiter } from '../../common/middleware/rate-limit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { hmacHex, randomOtp } from '../../common/utils/crypto';
import { kv } from '../../infra/kv';
import { enqueue } from '../../jobs/queue';
import { authRepository } from './auth.repository';
import { maskMobile, toSessionUser } from './auth.serializer';
import { OTP_RESEND_SECONDS, OTP_TTL_SECONDS, otpStore } from './otp-store';
import { burnVerifyTime, hashPassword, needsRehash, verifyPassword } from './password';
import { markSessionsRevoked } from './session-revocation';
import { loginLocationService, type LocationInput } from '../login-location/login-location.service';
import {
  ACCESS_TTL_SECONDS,
  RESET_TTL_SECONDS,
  newRefreshToken,
  parseRefreshToken,
  signAccessToken,
  signResetToken,
  verifyResetToken,
} from './tokens';

export const MAX_FAILED_LOGINS = 10;
export const LOCK_MINUTES = 30;
/** Two refreshes with the same token within this window are a race between tabs, not a stolen token. */
const REUSE_GRACE_MS = 10_000;
const DAY_MS = 86_400_000;

const limits = {
  loginPerIp: createLimiter({ name: 'login-ip', points: 5, durationSeconds: 60, message: 'Too many sign-in attempts. Please wait a minute' }),
  otpPerMobile: createLimiter({ name: 'otp-mobile', points: 3, durationSeconds: 3600, code: 'OTP_LIMIT', message: 'Too many code requests. Please wait an hour' }),
  otpPerIp: createLimiter({ name: 'otp-ip', points: 10, durationSeconds: 3600 }),
  verifyPerMobile: createLimiter({ name: 'verify-mobile', points: 5, durationSeconds: 600, message: 'Too many attempts. Please request a new code' }),
  resetPerIp: createLimiter({ name: 'reset-ip', points: 10, durationSeconds: 600 }),
  refreshPerIp: createLimiter({ name: 'refresh-ip', points: 60, durationSeconds: 60 }),
  refreshPerUser: createLimiter({ name: 'refresh-user', points: 10, durationSeconds: 60, message: 'Too many refresh requests' }),
  changePasswordPerUser: createLimiter({ name: 'change-password', points: 5, durationSeconds: 900 }),
};

/** Exposed for tests. */
export const authLimits = limits;

export interface IssuedSession {
  body: LoginResponse;
  /** Refresh cookie lifetime: null = browser-session cookie (rememberMe off). */
  cookieMaxAgeMs: number | null;
}

function refreshTtlMs(rememberMe: boolean): number {
  return (rememberMe ? env.REFRESH_TTL_REMEMBER_DAYS : env.REFRESH_TTL_DAYS) * DAY_MS;
}

function statusError(status: string): AppError | null {
  switch (status) {
    case 'pending_approval':
      return new AppError('PENDING_APPROVAL', "Your account is pending approval. You'll be notified once approved");
    case 'rejected':
      return new AppError('ACCOUNT_REJECTED', 'Your registration could not be approved');
    case 'deactivated':
      return new AppError('ACCOUNT_DEACTIVATED', 'Your account has been deactivated');
    default:
      return null;
  }
}

/** A family account whose link to the patient was removed (or never approved) has nothing to open. */
const accessRevoked = () => new AppError('ACCESS_REVOKED', 'Your access to this patient was removed');
const lostPatientAccess = (row: { role: string; familyLinks: readonly unknown[] }) => row.role === 'family' && row.familyLinks.length === 0;

function lockedError(until: Date): AppError {
  return new AppError('ACCOUNT_LOCKED', `Too many sign-in attempts. Your account is locked for ${LOCK_MINUTES} minutes`, {
    details: { lockedUntil: until.toISOString() },
  });
}

async function issueTokens(user: { id: string; role: UserRole }, sessionId: string) {
  return signAccessToken({ userId: user.id, role: user.role, sessionId });
}

/** "Send your location" and "lock your place" are normal steps of a caretaker's first sign-in, not attempts. */
const SIGN_IN_STEPS = new Set(['LOCATION_REQUIRED', 'LOCATION_NOT_LOCKED']);

/** Caretakers get their sign-in location state with the session (ADR 0016); other roles nothing extra. */
async function withLocationInfo(user: SessionUser, row: { id: string; role: string }, checkedOn: Date | null): Promise<SessionUser> {
  const info = await loginLocationService.sessionInfo(row, checkedOn);
  return info ? { ...user, loginLocation: info } : user;
}

export const authService = {
  /* ───────────── Sign in ───────────── */
  async login(input: LoginRequest, meta: RequestMeta): Promise<IssuedSession> {
    await limits.loginPerIp.consume(meta.ip ?? 'unknown');
    const db = getDb();

    const user = await authRepository.findByMobileForLogin(db, input.mobile);
    if (!user) {
      await burnVerifyTime(input.password);
      throw new AppError('INVALID_CREDENTIALS', 'Incorrect mobile number or password');
    }

    const now = new Date();
    // While locked, the password is not even checked (no guessing during the lock).
    if (user.lockUntil && user.lockUntil > now) throw lockedError(user.lockUntil);

    if (!(await verifyPassword(user.passwordHash, input.password))) {
      const attempts = await authRepository.incrementLoginAttempts(db, user.id);
      logger.info({ userId: user.id, attempts, requestId: meta.requestId }, 'failed sign-in');
      if (attempts >= MAX_FAILED_LOGINS) {
        const until = new Date(now.getTime() + LOCK_MINUTES * 60_000);
        await authRepository.lock(db, user.id, until, user.accountStatus === 'active');
        logger.warn({ userId: user.id, until }, 'account locked after failed sign-ins');
        throw lockedError(until);
      }
      throw new AppError('INVALID_CREDENTIALS', 'Incorrect mobile number or password');
    }

    // Right password: only now say what state the account is in.
    const blocked = statusError(user.accountStatus);
    if (blocked) throw blocked;
    if (lostPatientAccess(user)) throw accessRevoked();

    // Caretakers: the sign-in location rule, on every platform (ADR 0016). Only after the password and the account
    // checks, so a wrong password says nothing about location.
    let locationCheckedOn: Date | null = null;
    if (user.role === 'caretaker') {
      const located: LocationInput = { location: input.location, lockLocation: input.lockLocation };
      try {
        locationCheckedOn = (await loginLocationService.enforce(user.id, 'sign_in', located)).checkedOn;
      } catch (err) {
        if (err instanceof AppError && SIGN_IN_STEPS.has(err.code)) await limits.loginPerIp.refund(meta.ip ?? 'unknown');
        throw err;
      }
    }

    const sessionId = randomUUID();
    const refresh = newRefreshToken(sessionId);
    const ttl = refreshTtlMs(input.rememberMe);
    const rehash = needsRehash(user.passwordHash) ? await hashPassword(input.password) : undefined;

    await db.$transaction(async (tx) => {
      await authRepository.recordLogin(tx, user.id, { unlock: user.accountStatus === 'locked', ...(rehash ? { newPasswordHash: rehash } : {}) });
      await authRepository.createSession(tx, {
        id: sessionId,
        userId: user.id,
        refreshTokenHash: refresh.hash,
        platform: meta.platform,
        userAgent: meta.userAgent,
        ipAddress: meta.ip,
        rememberMe: input.rememberMe,
        expiresAt: new Date(now.getTime() + ttl),
        locationCheckedOn,
      });
      await writeAudit(tx, { action: 'login', resource: 'user', resourceId: user.id, resourceLabel: user.name, performedById: user.id, changes: { platform: meta.platform } }, meta);
    });

    const sessionUser = await withLocationInfo(await toSessionUser({ ...user, accountStatus: user.accountStatus === 'locked' ? 'active' : user.accountStatus }), user, locationCheckedOn);
    return {
      body: { token: await issueTokens(user, sessionId), refreshToken: refresh.token, expiresIn: ACCESS_TTL_SECONDS, user: sessionUser },
      cookieMaxAgeMs: input.rememberMe ? ttl : null,
    };
  },

  /* ───────────── Refresh (rotation + reuse detection) ───────────── */
  async refresh(token: string | undefined, meta: RequestMeta, located: Omit<RefreshRequest, 'refreshToken'> = {}): Promise<IssuedSession> {
    await limits.refreshPerIp.consume(meta.ip ?? 'unknown');
    const parsed = token ? parseRefreshToken(token) : null;
    if (!parsed) throw unauthorized('No valid refresh token');

    const db = getDb();
    const session = await authRepository.findSession(db, parsed.sessionId);
    const now = Date.now();
    if (!session || session.revokedAt || session.expiresAt.getTime() <= now) throw unauthorized('Session has ended');

    if (session.refreshTokenHash !== parsed.hash) {
      // An older token of a live session: it was rotated already, so someone is replaying it.
      if (now - session.lastUsedAt.getTime() < REUSE_GRACE_MS) throw unauthorized('Refresh token already used');
      const revoked = await authRepository.revokeSessions(db, session.userId);
      await markSessionsRevoked(revoked);
      logger.warn({ userId: session.userId, sessionId: session.id, revoked: revoked.length, ip: meta.ip }, 'refresh token reuse detected: all sessions revoked');
      throw unauthorized('Refresh token reuse detected');
    }

    await limits.refreshPerUser.consume(session.userId);

    const blocked = statusError(session.user.accountStatus);
    if (blocked) {
      const revoked = await authRepository.revokeSessions(db, session.userId, { only: [session.id] });
      await markSessionsRevoked(revoked, session.user.accountStatus === 'deactivated' ? 'deactivated' : 'revoked');
      throw blocked;
    }

    // Caretakers: one passed location check per India day, BEFORE rotation. A refusal leaves the token and the
    // session exactly as they were (no rotation, no revocation, not a reuse), so the same token works once the
    // caretaker is back at the house. Sessions from before this rule have no check date and go through it too.
    let checkedOn = session.locationCheckedOn;
    let checkedNow: Date | null = null;
    if (session.user.role === 'caretaker' && (await loginLocationService.dailyCheckDue(checkedOn))) {
      checkedNow = (await loginLocationService.enforce(session.userId, 'daily', { location: located.location, lockLocation: located.lockLocation })).checkedOn;
      checkedOn = checkedNow ?? checkedOn;
    }

    const next = newRefreshToken(session.id);
    const ttl = refreshTtlMs(session.rememberMe);
    const rotated = await authRepository.rotateSession(db, session.id, parsed.hash, next.hash, new Date(now + ttl), meta.ip, checkedNow);
    if (!rotated) throw unauthorized('Refresh token already used');

    const row = await authRepository.findSessionUser(db, session.userId);
    if (!row) throw unauthorized('Session has ended');
    if (lostPatientAccess(row)) {
      await markSessionsRevoked(await authRepository.revokeSessions(db, row.id, { only: [session.id] }), 'access_revoked');
      throw accessRevoked();
    }
    return {
      body: { token: await issueTokens(row, session.id), refreshToken: next.token, expiresIn: ACCESS_TTL_SECONDS, user: await withLocationInfo(await toSessionUser(row), row, checkedOn) } satisfies RefreshResponse,
      cookieMaxAgeMs: session.rememberMe ? ttl : null,
    };
  },

  /* ───────────── Sign out (this device) ───────────── */
  async logout(auth: AuthContext, refreshToken: string | undefined, meta: RequestMeta): Promise<void> {
    const db = getDb();
    const ids = new Set([auth.sessionId]);
    // The device may also hand over its refresh token (same session normally; revoke it too if not).
    const parsed = refreshToken ? parseRefreshToken(refreshToken) : null;
    if (parsed) ids.add(parsed.sessionId);

    const revoked = await db.$transaction(async (tx) => {
      const r = await authRepository.revokeSessions(tx, auth.userId, { only: [...ids] });
      await writeAudit(tx, { action: 'logout', resource: 'user', resourceId: auth.userId, performedById: auth.userId }, meta);
      return r;
    });
    await markSessionsRevoked([...new Set([...revoked, auth.sessionId])]);
  },

  /* ───────────── Forgot password: OTP by SMS ───────────── */
  async forgotPassword(mobile: string, meta: RequestMeta): Promise<ForgotPasswordResponse> {
    const response = (resendIn: number): ForgotPasswordResponse => ({
      message: 'If this number is registered, a verification code has been sent',
      expiresIn: OTP_TTL_SECONDS,
      maskedMobile: maskMobile(mobile),
      resendIn,
    });

    await limits.otpPerIp.consume(meta.ip ?? 'unknown');
    // Within the resend cooldown nothing is sent and nothing is counted.
    const cooldownLeft = await otpStore.startCooldown(mobile);
    if (cooldownLeft !== null) return response(cooldownLeft);
    await limits.otpPerMobile.consume(hmacHex(mobile));

    // Same answer and same work whether or not the number exists (no account enumeration).
    const user = await authRepository.findByMobile(getDb(), mobile);
    if (user && (user.accountStatus === 'active' || user.accountStatus === 'locked')) {
      const otp = randomOtp();
      await otpStore.save(mobile, otp);
      await enqueue('sms.send', { to: mobile, template: 'otp', params: { otp }, language: meta.language });
      logger.info({ userId: user.id, requestId: meta.requestId }, 'password reset code issued');
    }
    return response(OTP_RESEND_SECONDS);
  },

  async verifyOtp(mobile: string, otp: string): Promise<VerifyOtpResponse> {
    await limits.verifyPerMobile.consume(hmacHex(mobile));
    const check = await otpStore.check(mobile, otp);
    if (check.result === 'expired') throw new AppError('OTP_EXPIRED', 'This code has expired. Please request a new one');
    if (check.result === 'wrong') {
      throw new AppError('INVALID_OTP', 'Incorrect verification code', { details: { attemptsLeft: check.attemptsLeft }, fieldErrors: { otp: 'INVALID_OTP' } });
    }
    // A code is only ever stored for an existing account.
    const user = await authRepository.findByMobile(getDb(), mobile);
    if (!user) throw new AppError('OTP_EXPIRED', 'This code has expired. Please request a new one');
    return { resetToken: await signResetToken(user.id), expiresIn: RESET_TTL_SECONDS };
  },

  async resetPassword(resetToken: string, newPassword: string, meta: RequestMeta): Promise<{ message: string }> {
    await limits.resetPerIp.consume(meta.ip ?? 'unknown');
    const claims = await verifyResetToken(resetToken);
    // Single use: the token id is remembered until well after the token expires.
    if (!(await kv().setIfAbsent(`fc:reset-used:${claims.jti}`, '1', RESET_TTL_SECONDS * 2))) {
      throw new AppError('OTP_EXPIRED', 'This reset link was already used. Please request a new code');
    }

    const db = getDb();
    const user = await authRepository.findWithPassword(db, claims.userId);
    if (!user) throw new AppError('OTP_EXPIRED', 'This reset link has expired. Please request a new code');

    const hash = await hashPassword(newPassword);
    const revoked = await db.$transaction(async (tx) => {
      await authRepository.setPassword(tx, user.id, hash, { unlock: user.accountStatus === 'locked' });
      const r = await authRepository.revokeSessions(tx, user.id);
      await writeAudit(tx, { action: 'password_change', resource: 'user', resourceId: user.id, resourceLabel: user.name, performedById: user.id, changes: { via: 'otp_reset', sessionsRevoked: r.length } }, meta);
      return r;
    });
    await markSessionsRevoked(revoked);
    return { message: 'Password changed. Please sign in with your new password' };
  },

  /* ───────────── Change password (signed in) ───────────── */
  async changePassword(auth: AuthContext, currentPassword: string, newPassword: string, meta: RequestMeta): Promise<{ message: string }> {
    await limits.changePasswordPerUser.consume(auth.userId);
    const db = getDb();
    const user = await authRepository.findWithPassword(db, auth.userId);
    if (!user) throw unauthorized();

    if (!(await verifyPassword(user.passwordHash, currentPassword))) {
      throw new AppError('WRONG_PASSWORD', 'Current password is incorrect', { fieldErrors: { currentPassword: 'password.current' } });
    }
    if (newPassword === currentPassword) {
      throw new AppError('SAME_PASSWORD', 'New password must be different from the current one', { fieldErrors: { newPassword: 'password.same' } });
    }

    const hash = await hashPassword(newPassword);
    const revoked = await db.$transaction(async (tx) => {
      await authRepository.setPassword(tx, user.id, hash, { unlock: false });
      // This device stays signed in; every other session ends.
      const r = await authRepository.revokeSessions(tx, user.id, { except: auth.sessionId });
      await writeAudit(tx, { action: 'password_change', resource: 'user', resourceId: user.id, resourceLabel: user.name, performedById: user.id, changes: { via: 'change_password', sessionsRevoked: r.length } }, meta);
      return r;
    });
    await markSessionsRevoked(revoked);
    return { message: 'Password changed' };
  },
};

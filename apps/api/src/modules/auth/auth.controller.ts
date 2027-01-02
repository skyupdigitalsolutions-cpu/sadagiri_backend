import type { CookieOptions, Request, RequestHandler, Response } from 'express';
import { LOCATION_ERROR_CODES } from '@fc/contracts';
import { env, isProd } from '../../config/env';
import { AppError } from '../../common/errors';
import { sendData } from '../../common/http';
import { authOf, metaOf } from '../../common/context';
import { parse } from '../../common/validation';
import { authService, type IssuedSession } from './auth.service';
import { changePasswordBody, forgotPasswordBody, loginBody, refreshBody, resetPasswordBody, verifyOtpBody } from './auth.schemas';

/** The refresh cookie is only ever sent to /api/v1/auth/* and is unreadable by scripts. */
const COOKIE_PATH = '/api/v1/auth';
const cookieBase: CookieOptions = { httpOnly: true, secure: isProd, sameSite: 'strict', path: COOKIE_PATH };

/** Web callers (no X-Platform header) also get the refresh token as an httpOnly cookie. */
function sendSession(req: Request, res: Response, issued: IssuedSession): void {
  if (metaOf(req).platform === 'web') {
    res.cookie(env.REFRESH_COOKIE_NAME, issued.body.refreshToken, {
      ...cookieBase,
      ...(issued.cookieMaxAgeMs === null ? {} : { maxAge: issued.cookieMaxAgeMs }),
    });
  }
  res.setHeader('Cache-Control', 'no-store');
  sendData(res, issued.body);
}

function cookieToken(req: Request): string | undefined {
  const cookies = req.cookies as Record<string, string | undefined> | undefined;
  return cookies?.[env.REFRESH_COOKIE_NAME];
}

export const authController = {
  login: (async (req, res) => {
    const body = parse(loginBody, req.body);
    sendSession(req, res, await authService.login(body, metaOf(req)));
  }) satisfies RequestHandler,

  refresh: (async (req, res) => {
    const body = parse(refreshBody, req.body);
    // Token from the body first, else the httpOnly cookie (web).
    try {
      sendSession(req, res, await authService.refresh(body.refreshToken ?? cookieToken(req), metaOf(req), { location: body.location, lockLocation: body.lockLocation }));
    } catch (err) {
      // A dead session's cookie is useless: drop it. Keep it on rate limits, server errors and a refused location
      // check (the session is still alive: the same cookie works once the caretaker is at the house).
      const locationRefusal = err instanceof AppError && (LOCATION_ERROR_CODES as readonly string[]).includes(err.code);
      if (err instanceof AppError && (err.status === 401 || err.status === 403) && !locationRefusal) res.clearCookie(env.REFRESH_COOKIE_NAME, cookieBase);
      throw err;
    }
  }) satisfies RequestHandler,

  logout: (async (req, res) => {
    const body = parse(refreshBody, req.body);
    await authService.logout(authOf(req), body.refreshToken ?? cookieToken(req), metaOf(req));
    res.clearCookie(env.REFRESH_COOKIE_NAME, cookieBase);
    sendData(res, null);
  }) satisfies RequestHandler,

  forgotPassword: (async (req, res) => {
    const { mobile } = parse(forgotPasswordBody, req.body);
    sendData(res, await authService.forgotPassword(mobile, metaOf(req)));
  }) satisfies RequestHandler,

  verifyOtp: (async (req, res) => {
    const { mobile, otp } = parse(verifyOtpBody, req.body);
    res.setHeader('Cache-Control', 'no-store');
    sendData(res, await authService.verifyOtp(mobile, otp));
  }) satisfies RequestHandler,

  resetPassword: (async (req, res) => {
    const body = parse(resetPasswordBody, req.body);
    res.clearCookie(env.REFRESH_COOKIE_NAME, cookieBase);
    sendData(res, await authService.resetPassword(body.resetToken, body.newPassword, metaOf(req)));
  }) satisfies RequestHandler,

  changePassword: (async (req, res) => {
    const auth = authOf(req);
    const body = parse(changePasswordBody(auth.role), req.body);
    sendData(res, await authService.changePassword(auth, body.currentPassword, body.newPassword, metaOf(req)));
  }) satisfies RequestHandler,
};

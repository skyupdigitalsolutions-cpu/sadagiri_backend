import type { Request } from 'express';
import type { UserRole } from '@fc/contracts';

export type ClientPlatform = 'android' | 'ios' | 'web';

/** The signed-in caller, set by the authenticate middleware from the access token. */
export interface AuthContext {
  userId: string;
  role: UserRole;
  /** Session (device) the access token was issued for. */
  sessionId: string;
}

/** What services need to know about the request, without depending on Express. */
export interface RequestMeta {
  requestId: string;
  ip: string | null;
  userAgent: string | null;
  platform: ClientPlatform;
  language: string;
}

/** `X-Platform: android|ios` = mobile app; no header (or anything else) = web. */
export function platformOf(req: Request): ClientPlatform {
  const p = req.get('x-platform')?.toLowerCase();
  return p === 'android' || p === 'ios' ? p : 'web';
}

export function metaOf(req: Request): RequestMeta {
  const ua = req.get('user-agent');
  return {
    requestId: req.requestId,
    ip: req.ip ?? null,
    userAgent: ua ? ua.slice(0, 500) : null,
    platform: platformOf(req),
    language: req.language,
  };
}

/** Use in handlers behind `authenticate`; throws if the middleware did not run (a wiring bug). */
export function authOf(req: Request): AuthContext {
  if (!req.auth) throw new Error('authOf() called on a route without authentication');
  return req.auth;
}

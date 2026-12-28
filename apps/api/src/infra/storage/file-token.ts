import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env';

/**
 * Self-contained, short-lived file tokens for the local storage driver: `<payload>.<hmac>`, both base64url.
 * The payload names the upload id (never the storage key), the disposition and the expiry. Expired or
 * tampered tokens are refused with 403 (spec: "Access file with expired signed URL → 403").
 */
export interface FileTokenPayload {
  /** uploads.id */
  f: string;
  /** i = inline, a = attachment */
  d: 'i' | 'a';
  /** Expiry, seconds since epoch. */
  e: number;
  /** t = the upload's thumbnail instead of the original (absent = original). */
  v?: 't';
}

const sign = (payload: string) => createHmac('sha256', env.FILE_URL_SECRET).update(`file:${payload}`).digest();

export function createFileToken(payload: FileTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body).toString('base64url')}`;
}

export type FileTokenResult = { ok: true; payload: FileTokenPayload } | { ok: false; reason: 'invalid' | 'expired' };

export function verifyFileToken(token: string, nowSeconds = Math.floor(Date.now() / 1000)): FileTokenResult {
  const [body, mac] = token.split('.');
  if (!body || !mac || token.split('.').length !== 2) return { ok: false, reason: 'invalid' };
  const expected = sign(body);
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'invalid' };

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!isPayload(payload)) return { ok: false, reason: 'invalid' };
  if (payload.e <= nowSeconds) return { ok: false, reason: 'expired' };
  return { ok: true, payload };
}

function isPayload(v: unknown): v is FileTokenPayload {
  if (!v || typeof v !== 'object') return false;
  const p = v as Record<string, unknown>;
  return typeof p.f === 'string' && /^[0-9a-f-]{36}$/.test(p.f) && (p.d === 'i' || p.d === 'a') && typeof p.e === 'number' && (p.v === undefined || p.v === 't');
}

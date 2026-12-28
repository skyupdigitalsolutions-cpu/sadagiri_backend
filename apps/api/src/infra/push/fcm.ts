import { SignJWT, importPKCS8 } from 'jose';
import { logger } from '../../common/logger';
import type { PushMessage, PushProvider, PushTarget } from './push';

/**
 * Firebase Cloud Messaging, HTTP v1 API. Authenticates with a service account (OAuth 2 JWT bearer grant,
 * access token cached until shortly before it expires) and sends one request per device token (v1 has no
 * multicast). Tokens FCM reports as gone (UNREGISTERED, SENDER_ID_MISMATCH, or an invalid registration token)
 * are returned so push.ts deletes them from device_tokens. 429/5xx/network errors are retried with backoff;
 * other errors are logged and that device is skipped. Tokens are never logged in full.
 */
export interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

export interface FcmDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Attempts per device for retryable failures. */
  maxAttempts?: number;
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const RETRYABLE = new Set([429, 500, 502, 503, 504]);

/** An iOS APNs device token (64 hex chars): expo-notifications' getDevicePushTokenAsync on iOS. FCM cannot use it. */
export const isApnsToken = (t: PushTarget) => t.platform === 'ios' && /^[0-9a-f]{64}$/i.test(t.token);
const tail = (token: string) => `…${token.slice(-6)}`;

interface FcmErrorBody {
  error?: { code?: number; status?: string; message?: string; details?: Array<{ '@type'?: string; errorCode?: string }> };
}

/** Whether FCM's error means the token will never work again. */
export function isDeadToken(status: number, body: FcmErrorBody): boolean {
  const e = body.error;
  const codes = (e?.details ?? []).map((d) => d.errorCode).filter(Boolean);
  if (codes.includes('UNREGISTERED') || codes.includes('SENDER_ID_MISMATCH')) return true;
  if (status === 404 && e?.status === 'NOT_FOUND') return true;
  return status === 400 && (codes.includes('INVALID_ARGUMENT') || e?.status === 'INVALID_ARGUMENT') && /registration token/i.test(e?.message ?? '');
}

export function fcmMessage(token: string, m: PushMessage) {
  return {
    message: {
      token,
      notification: { title: m.title, body: m.body },
      // Data values must be strings. `link` opens the matching screen when the notification is tapped.
      data: { notificationId: m.notificationId, type: m.type, ...(m.link ? { link: m.link } : {}) },
      android: {
        priority: m.urgent ? 'HIGH' : 'NORMAL',
        notification: { channel_id: m.androidChannel, sound: 'default', tag: m.notificationId },
      },
      apns: {
        headers: { 'apns-priority': m.urgent ? '10' : '5' },
        payload: { aps: { sound: 'default' } },
      },
    },
  };
}

export function createFcmProvider(account: ServiceAccount, deps: FcmDeps = {}): PushProvider {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxAttempts = deps.maxAttempts ?? 3;
  const sendUrl = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.projectId)}/messages:send`;
  let cached: { token: string; expiresAt: number } | null = null;
  let warnedApns = false;

  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt - 60_000 > Date.now()) return cached.token;
    const key = await importPKCS8(account.privateKey, 'RS256');
    const nowSec = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(account.clientEmail)
      .setSubject(account.clientEmail)
      .setAudience(TOKEN_URL)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 3600)
      .sign(key);
    const res = await doFetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`FCM OAuth token request failed with ${res.status}`);
    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) throw new Error('FCM OAuth response had no access_token');
    cached = { token: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 };
    return cached.token;
  }

  /** 'sent' | 'dead' (remove the token) | 'failed' (kept; logged). */
  async function sendOne(target: PushTarget, message: PushMessage): Promise<'sent' | 'dead' | 'failed'> {
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      let status: number;
      let body: FcmErrorBody = {};
      let retryAfterMs: number | null = null;
      try {
        const res = await doFetch(sendUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await accessToken()}` },
          body: JSON.stringify(fcmMessage(target.token, message)),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return 'sent';
        status = res.status;
        body = (await res.json().catch(() => ({}))) as FcmErrorBody;
        const ra = Number(res.headers.get('retry-after'));
        if (Number.isFinite(ra) && ra > 0) retryAfterMs = Math.min(ra * 1000, 30_000);
      } catch (err) {
        // Network error or timeout: retryable.
        status = 0;
        if (attempt >= maxAttempts) {
          logger.warn({ err, device: tail(target.token), type: message.type }, 'FCM send failed (network)');
          return 'failed';
        }
        await sleep(500 * 2 ** (attempt - 1));
        continue;
      }
      if (status === 401 && !refreshed) {
        // Access token revoked or expired early: get a new one once.
        cached = null;
        refreshed = true;
        attempt -= 1;
        continue;
      }
      if (isDeadToken(status, body)) return 'dead';
      if (RETRYABLE.has(status) && attempt < maxAttempts) {
        await sleep(retryAfterMs ?? 500 * 2 ** (attempt - 1));
        continue;
      }
      logger.warn({ status, fcmStatus: body.error?.status, device: tail(target.token), type: message.type }, 'FCM send failed');
      return 'failed';
    }
  }

  return {
    async send(targets, message) {
      const invalidTokens: string[] = [];
      for (const t of targets) {
        if (isApnsToken(t)) {
          // Kept, not deleted: valid for APNs, just not deliverable through FCM (see docs/deploy.md, push).
          if (!warnedApns) logger.warn({ device: tail(t.token) }, 'iOS APNs device token skipped: FCM HTTP v1 needs an FCM registration token');
          warnedApns = true;
          continue;
        }
        if ((await sendOne(t, message)) === 'dead') invalidTokens.push(t.token);
      }
      return { invalidTokens };
    },
  };
}

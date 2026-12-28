import { describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { pushChannel } from '@fc/contracts';
import { createFcmProvider, fcmMessage, isDeadToken } from '../../src/infra/push/fcm';
import type { PushMessage } from '../../src/infra/push/push';
import { parseServiceAccount } from '../../src/config/env';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const account = { projectId: 'sadagiri-test', clientEmail: 'push@sadagiri-test.iam.gserviceaccount.com', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
const SEND_URL = 'https://fcm.googleapis.com/v1/projects/sadagiri-test/messages:send';
const msg: PushMessage = { title: 'Emergency for Ravi', body: 'Fall reported', link: 'emergency/a1', notificationId: 'n1', type: 'emergency_reported', androidChannel: 'alerts', urgent: true };
const android = (token: string) => ({ token, platform: 'android' as const });

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const oauthOk = () => json(200, { access_token: 'ya29.test', expires_in: 3600, token_type: 'Bearer' });
const fcmError = (status: number, fcmStatus: string, message: string, errorCode?: string) =>
  json(status, { error: { code: status, status: fcmStatus, message, details: errorCode ? [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }] : [] } });

/** fetch mock: OAuth answers from `oauth`, sends from the `sends` queue (then 200). */
function mockFetch(sends: Array<Response | Error> = []) {
  return vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    if (String(url) === 'https://oauth2.googleapis.com/token') return oauthOk();
    const next = sends.shift();
    if (next instanceof Error) throw next;
    return next ?? json(200, { name: 'projects/sadagiri-test/messages/1' });
  });
}
const sends = (f: ReturnType<typeof mockFetch>) => f.mock.calls.filter(([u]) => String(u) === SEND_URL);
const noSleep = async () => undefined;

describe('FCM HTTP v1 provider (mocked fetch)', () => {
  it('gets an OAuth token with a signed service-account JWT, caches it, and sends one request per token', async () => {
    const f = mockFetch();
    const fcm = createFcmProvider(account, { fetch: f as unknown as typeof fetch, sleep: noSleep });
    expect(await fcm.send([android('tok-a'), android('tok-b')], msg)).toEqual({ invalidTokens: [] });
    await fcm.send([android('tok-c')], msg);

    const oauth = f.mock.calls.filter(([u]) => String(u).startsWith('https://oauth2'));
    expect(oauth).toHaveLength(1); // cached across sends
    const form = new URLSearchParams(String(oauth[0]![1]!.body));
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const assertion = form.get('assertion')!;
    expect(decodeProtectedHeader(assertion)).toMatchObject({ alg: 'RS256', typ: 'JWT' });
    expect(decodeJwt(assertion)).toMatchObject({ iss: account.clientEmail, sub: account.clientEmail, aud: 'https://oauth2.googleapis.com/token', scope: 'https://www.googleapis.com/auth/firebase.messaging' });

    expect(sends(f)).toHaveLength(3);
    const [, init] = sends(f)[0]!;
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer ya29.test');
    expect(JSON.parse(String(init!.body)).message.token).toBe('tok-a');
  });

  it('message: notification, string data with the deep link, Android channel and priority, APNs sound', () => {
    expect(fcmMessage('tok', msg)).toEqual({
      message: {
        token: 'tok',
        notification: { title: 'Emergency for Ravi', body: 'Fall reported' },
        data: { notificationId: 'n1', type: 'emergency_reported', link: 'emergency/a1' },
        android: { priority: 'HIGH', notification: { channel_id: 'alerts', sound: 'default', tag: 'n1' } },
        apns: { headers: { 'apns-priority': '10' }, payload: { aps: { sound: 'default' } } },
      },
    });
    const routine = fcmMessage('tok', { ...msg, type: 'care_update_approved', androidChannel: 'care_updates', urgent: false, link: null }).message;
    expect(routine.android).toMatchObject({ priority: 'NORMAL', notification: { channel_id: 'care_updates' } });
    expect(routine.data).not.toHaveProperty('link');
  });

  it('emergencies go to the maximum-importance channel on care-mobile; family channels follow their preferences', () => {
    expect(pushChannel('doctor', 'emergency_reported')).toBe('alerts');
    expect(pushChannel('caretaker', 'visit_missed')).toBe('alerts');
    expect(pushChannel('admin', 'emergency_reported')).toBe('alerts');
    expect(pushChannel('family', 'care_update_approved')).toBe('care_updates');
    expect(pushChannel('family', 'account_approved')).toBe('account');
  });

  it('reports dead tokens (UNREGISTERED, invalid registration token, sender mismatch) so they are deleted; keeps the rest', async () => {
    const f = mockFetch([
      fcmError(404, 'NOT_FOUND', 'Requested entity was not found.', 'UNREGISTERED'),
      fcmError(400, 'INVALID_ARGUMENT', 'The registration token is not a valid FCM registration token', 'INVALID_ARGUMENT'),
      fcmError(403, 'PERMISSION_DENIED', 'SenderId mismatch', 'SENDER_ID_MISMATCH'),
      fcmError(400, 'INVALID_ARGUMENT', 'Invalid value at message.android.notification.channel_id', 'INVALID_ARGUMENT'),
    ]);
    const fcm = createFcmProvider(account, { fetch: f as unknown as typeof fetch, sleep: noSleep });
    const res = await fcm.send([android('gone'), android('garbage'), android('other-project'), android('fine-but-bad-payload'), android('ok')], msg);
    expect(res.invalidTokens).toEqual(['gone', 'garbage', 'other-project']);
  });

  it('retries 429/5xx (honouring Retry-After) and network errors, then gives up without dropping the token', async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const f = mockFetch([json(503, {}), json(429, {}, { 'Retry-After': '2' }), new Error('ECONNRESET'), new Error('timeout'), new Error('timeout')]);
    const fcm = createFcmProvider(account, { fetch: f as unknown as typeof fetch, sleep, maxAttempts: 3 });
    // tok-1: 503, 429, then network error → 3 attempts, failed.  tok-2: timeout, timeout, 200 → sent.
    expect(await fcm.send([android('tok-1'), android('tok-2')], msg)).toEqual({ invalidTokens: [] });
    expect(sends(f)).toHaveLength(6);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 2000, 500, 1000]);
  });

  it('a 401 refreshes the access token once', async () => {
    const f = mockFetch([fcmError(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.')]);
    const fcm = createFcmProvider(account, { fetch: f as unknown as typeof fetch, sleep: noSleep });
    await fcm.send([android('tok')], msg);
    expect(f.mock.calls.filter(([u]) => String(u).startsWith('https://oauth2'))).toHaveLength(2);
    expect(sends(f)).toHaveLength(2);
  });

  it('iOS APNs device tokens are skipped (FCM cannot deliver them) and kept', async () => {
    const f = mockFetch();
    const fcm = createFcmProvider(account, { fetch: f as unknown as typeof fetch, sleep: noSleep });
    const apns = { token: 'a'.repeat(64), platform: 'ios' as const };
    expect(await fcm.send([apns], msg)).toEqual({ invalidTokens: [] });
    expect(sends(f)).toHaveLength(0);
  });

  it('isDeadToken ignores payload errors and quota errors', () => {
    expect(isDeadToken(400, { error: { status: 'INVALID_ARGUMENT', message: 'Invalid JSON payload' } })).toBe(false);
    expect(isDeadToken(429, { error: { status: 'RESOURCE_EXHAUSTED', details: [{ errorCode: 'QUOTA_EXCEEDED' }] } })).toBe(false);
  });

  it('service account from env: raw JSON or base64; missing fields → null', () => {
    const raw = JSON.stringify({ type: 'service_account', project_id: 'p', client_email: 'e@p.iam.gserviceaccount.com', private_key: account.privateKey });
    expect(parseServiceAccount(raw)).toEqual({ projectId: 'p', clientEmail: 'e@p.iam.gserviceaccount.com', privateKey: account.privateKey });
    expect(parseServiceAccount(Buffer.from(raw).toString('base64'))?.projectId).toBe('p');
    expect(parseServiceAccount('{"project_id":"p"}')).toBeNull();
    expect(parseServiceAccount('not json')).toBeNull();
    expect(parseServiceAccount(undefined)).toBeNull();
  });
});

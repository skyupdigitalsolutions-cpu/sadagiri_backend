import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Writable } from 'node:stream';

const { env } = await import('../../src/config/env');
const { logger } = await import('../../src/common/logger');
const { sendOtpSms, sendWelcomeSms, setSmsDeps } = await import('../../src/infra/sms/sms');

const OTP = '482913';
const PASSWORD = 'Tmp-9kQ2-xZ71';
const saved = { ...env };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// Capture everything the provider logs, to prove the OTP / password never appear.
const logged: string[] = [];
const sink = new Writable({ write(chunk, _enc, cb) { logged.push(String(chunk)); cb(); } });
const realChild = logger;
let fetchMock: ReturnType<typeof vi.fn>;
let sleep: ReturnType<typeof vi.fn>;

beforeEach(() => {
  Object.assign(env, { SMS_PROVIDER: 'msg91', MSG91_AUTH_KEY: 'auth-key-test', MSG91_OTP_TEMPLATE_ID: 'tpl-otp', MSG91_WELCOME_TEMPLATE_ID: 'tpl-welcome', MSG91_MAX_ATTEMPTS: 3 });
  fetchMock = vi.fn();
  sleep = vi.fn(async () => undefined);
  setSmsDeps({ fetch: fetchMock as unknown as typeof fetch, sleep: sleep as unknown as (ms: number) => Promise<void> });
  logged.length = 0;
  vi.spyOn(realChild, 'warn').mockImplementation(((obj: unknown, msg?: string) => void sink.write(JSON.stringify({ obj, msg }))) as never);
  vi.spyOn(realChild, 'error').mockImplementation(((obj: unknown, msg?: string) => void sink.write(JSON.stringify({ obj, msg }))) as never);
});
afterAll(() => {
  Object.assign(env, saved);
  setSmsDeps({});
  vi.restoreAllMocks();
});

describe('MSG91 provider (mocked fetch)', () => {
  it('OTP: v5/otp with the template id, the number without "+", the auth key header', async () => {
    fetchMock.mockResolvedValue(json(200, { type: 'success', request_id: 'r1' }));
    await sendOtpSms({ to: '+919876543210', otp: OTP, language: 'kn' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://control.msg91.com/api/v5/otp');
    expect(init.headers).toMatchObject({ authkey: 'auth-key-test', 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual({ template_id: 'tpl-otp', mobile: '919876543210', otp: OTP });
  });

  it('welcome: v5/flow with the template variables', async () => {
    fetchMock.mockResolvedValue(json(200, { type: 'success', message: 'm1' }));
    await sendWelcomeSms({ to: '+919876543210', name: 'Lakshmi', password: PASSWORD, language: 'en' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://control.msg91.com/api/v5/flow');
    expect(JSON.parse(init.body)).toEqual({ template_id: 'tpl-welcome', recipients: [{ mobiles: '919876543210', name: 'Lakshmi', password: PASSWORD }] });
  });

  it('retries network errors, timeouts, 429 and 5xx with backoff, then succeeds', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(json(503, {})).mockResolvedValueOnce(json(200, { type: 'success' }));
    await sendOtpSms({ to: '+919876543210', otp: OTP, language: 'en' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000]);
  });

  it('gives up after MSG91_MAX_ATTEMPTS', async () => {
    env.MSG91_MAX_ATTEMPTS = 2;
    fetchMock.mockResolvedValue(json(429, { type: 'error', message: 'Too many requests' }));
    await expect(sendOtpSms({ to: '+919876543210', otp: OTP, language: 'en' })).rejects.toThrow(/HTTP 429/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a 4xx or a 200 with type "error" fails at once (no retry)', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { type: 'error', message: 'Invalid template id' }));
    await expect(sendOtpSms({ to: '+919876543210', otp: OTP, language: 'en' })).rejects.toThrow(/\(error\): Invalid template id/);
    fetchMock.mockResolvedValueOnce(json(401, { type: 'error', message: 'Authentication failure' }));
    await expect(sendOtpSms({ to: '+919876543210', otp: OTP, language: 'en' })).rejects.toThrow(/HTTP 401/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('never logs or throws the OTP or the password, even when MSG91 echoes them; the mobile is masked', async () => {
    fetchMock.mockResolvedValue(json(500, { type: 'error', message: `could not deliver ${OTP}` }));
    const otpErr = await sendOtpSms({ to: '+919876543210', otp: OTP, language: 'en' }).then(() => new Error('sent'), (e: unknown) => e as Error);
    fetchMock.mockResolvedValue(json(500, { type: 'error', message: `bad variable password=${PASSWORD}` }));
    const pwErr = await sendWelcomeSms({ to: '+919876543210', name: 'L', password: PASSWORD, language: 'en' }).then(() => new Error('sent'), (e: unknown) => e as Error);
    expect(otpErr.message).not.toContain(OTP);
    expect(pwErr.message).not.toContain(PASSWORD);
    expect(logged.length).toBeGreaterThan(0);
    const all = logged.join('\n');
    expect(all).not.toContain(OTP);
    expect(all).not.toContain(PASSWORD);
    expect(all).not.toContain('9876543210');
    expect(all).toContain('…3210');
  });

  it('sms.send jobs run once and are removed from Redis whatever the outcome', async () => {
    const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../../src/jobs/queue.ts', import.meta.url), 'utf8'));
    expect(src).toMatch(/'sms\.send': \{ attempts: 1, removeOnComplete: true, removeOnFail: true \}/);
  });
});

describe('env: providers are checked at startup', async () => {
  const { parseEnv } = await import('../../src/config/env');
  const base = { ...process.env } as Record<string, string | undefined>;
  const issues = (over: Record<string, string>) => {
    const r = parseEnv({ ...base, ...over });
    return r.success ? [] : r.error.issues.map((i) => i.path.join('.'));
  };
  it('msg91 needs the auth key and both template ids', () => {
    expect(issues({ SMS_PROVIDER: 'msg91' })).toContain('MSG91_AUTH_KEY');
    expect(issues({ SMS_PROVIDER: 'msg91', MSG91_AUTH_KEY: 'k', MSG91_OTP_TEMPLATE_ID: 'a', MSG91_WELCOME_TEMPLATE_ID: 'b' })).toEqual([]);
  });
  it('s3 needs bucket and keys; fcm needs a valid service account', () => {
    expect(issues({ STORAGE_DRIVER: 's3' })).toEqual(expect.arrayContaining(['S3_BUCKET']));
    expect(issues({ STORAGE_DRIVER: 's3', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's', S3_ENDPOINT: 'https://x.supabase.co/storage/v1/s3' })).toEqual([]);
    expect(issues({ PUSH_PROVIDER: 'fcm', FCM_SERVICE_ACCOUNT_JSON: '{}' })).toContain('FCM_SERVICE_ACCOUNT_JSON');
  });
  it('production refuses local storage, console SMS and console push, and http origins', () => {
    const prod = issues({ NODE_ENV: 'production', CORS_ORIGINS: 'http://admin.example.com' });
    expect(prod).toEqual(expect.arrayContaining(['STORAGE_DRIVER', 'SMS_PROVIDER', 'PUSH_PROVIDER', 'CORS_ORIGINS', 'PUBLIC_BASE_URL']));
  });
});

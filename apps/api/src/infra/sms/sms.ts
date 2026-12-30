import { env } from '../../config/env';
import { logger } from '../../common/logger';
import { registerJob } from '../../jobs/queue';

/**
 * SMS. Development (SMS_PROVIDER=console, refused in production by env.ts unless APP_ENV=staging, a test
 * deployment with sample data) writes the message to the API log only; it never reaches an API response.
 * Production uses MSG91 with DLT-registered templates: in India every transactional SMS must match a template
 * registered on the DLT platform. Each template is created in the MSG91 dashboard with its DLT template id
 * (DLT_TE_ID) and sender id; the API sends MSG91's template id (MSG91_OTP_TEMPLATE_ID,
 * MSG91_WELCOME_TEMPLATE_ID) and the variable values, and MSG91 applies the DLT template id and sender.
 *
 * Retries: network errors, timeouts, 429 and 5xx are retried up to MSG91_MAX_ATTEMPTS with backoff. A 4xx or
 * a body with type "error" (bad auth key, unknown template, invalid number) fails at once. The sms.send job
 * itself runs once (jobs/queue.ts), so attempts don't multiply.
 *
 * Secrets: the OTP and the temporary password never appear in logs or error messages (MSG91's own message is
 * scrubbed of them before logging), and the job is removed from Redis whatever the outcome.
 */
export interface OtpSms {
  to: string;
  otp: string;
  language: string;
}

export interface WelcomeSms {
  to: string;
  name: string;
  password: string;
  language: string;
}

export interface Msg91Deps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}
let deps: Msg91Deps = {};
/** Tests swap in a mocked fetch and an instant sleep. */
export function setSmsDeps(d: Msg91Deps): void {
  deps = d;
}

const BASE = 'https://control.msg91.com/api/v5';
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
/** "+919876543210" → "919876543210" (MSG91 wants the country code without "+"). */
const msisdn = (e164: string) => e164.replace(/^\+/, '');
/** Last 4 digits only, for logs. */
export const maskMobile = (e164: string) => `…${e164.slice(-4)}`;

export class SmsError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'SmsError';
  }
}

const scrub = (text: string, secrets: string[]) => secrets.filter(Boolean).reduce((t, s) => t.split(s).join('[redacted]'), text).slice(0, 200);

/** One MSG91 call with retries. `secrets` are removed from anything logged or thrown. */
async function msg91(path: '/otp' | '/flow', body: Record<string, unknown>, to: string, secrets: string[]): Promise<void> {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const max = env.MSG91_MAX_ATTEMPTS;
  for (let attempt = 1; ; attempt++) {
    let failure: SmsError;
    try {
      const res = await doFetch(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', authkey: env.MSG91_AUTH_KEY ?? '' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => ({}))) as { type?: string; message?: unknown };
      if (res.ok && json.type === 'success') return;
      const detail = scrub(typeof json.message === 'string' ? json.message : '', secrets);
      failure = new SmsError(`MSG91 ${path} failed: HTTP ${res.status}${json.type ? ` (${json.type})` : ''}${detail ? `: ${detail}` : ''}`, RETRYABLE.has(res.status));
    } catch (err) {
      // Network error or the 10 s timeout. The error text comes from fetch (no request body in it).
      failure = new SmsError(`MSG91 ${path} unreachable: ${err instanceof Error ? err.name : 'error'}`, true);
    }
    if (!failure.retryable || attempt >= max) {
      logger.error({ to: maskMobile(to), path, attempts: attempt, reason: failure.message }, 'SMS not sent');
      throw failure;
    }
    const delay = 1_000 * 2 ** (attempt - 1);
    logger.warn({ to: maskMobile(to), path, attempt, retryInMs: delay, reason: failure.message }, 'SMS send failed, retrying');
    await sleep(delay);
  }
}

/** MSG91 OTP API: the template contains the ##OTP## variable; MSG91 fills in the code the API generated. */
export async function sendOtpSms(sms: OtpSms): Promise<void> {
  if (env.SMS_PROVIDER !== 'msg91') {
    logger.warn({ to: sms.to, language: sms.language }, `[DEV SMS] Family Connect verification code for ${sms.to}: ${sms.otp} (expires in 10 minutes)`);
    return;
  }
  await msg91('/otp', { template_id: env.MSG91_OTP_TEMPLATE_ID, mobile: msisdn(sms.to), otp: sms.otp }, sms.to, [sms.otp]);
}

/**
 * An admin created the account with "generate a password": the temporary password goes to the person's
 * mobile (spec: caretaker form). MSG91 Flow API; the template's variables are `name` and `password`.
 */
export async function sendWelcomeSms(sms: WelcomeSms): Promise<void> {
  if (env.SMS_PROVIDER !== 'msg91') {
    logger.warn({ to: sms.to, language: sms.language }, `[DEV SMS] Welcome to Family Connect, ${sms.name}. Sign in with ${sms.to} and the temporary password ${sms.password}`);
    return;
  }
  await msg91('/flow', { template_id: env.MSG91_WELCOME_TEMPLATE_ID, recipients: [{ mobiles: msisdn(sms.to), name: sms.name, password: sms.password }] }, sms.to, [sms.password]);
}

registerJob('sms.send', async (data) => {
  const { otp, name, password } = data.params;
  if (data.template === 'otp' && otp) await sendOtpSms({ to: data.to, otp, language: data.language });
  if (data.template === 'welcome' && name && password) await sendWelcomeSms({ to: data.to, name, password, language: data.language });
});

import { kv } from '../../infra/kv';
import { hmacHex, safeEqualHex } from '../../common/utils/crypto';

export const OTP_TTL_SECONDS = 600;
export const OTP_RESEND_SECONDS = 60;
export const OTP_MAX_ATTEMPTS = 3;

interface StoredOtp {
  /** HMAC of mobile + code: the code itself is never stored. */
  h: string;
  attempts: number;
}

// Keys carry an HMAC of the mobile number, never the number itself.
const otpKey = (mobile: string) => `fc:otp:${hmacHex(mobile)}`;
const cooldownKey = (mobile: string) => `fc:otp-cooldown:${hmacHex(mobile)}`;
const digest = (mobile: string, otp: string) => hmacHex(`otp:${mobile}:${otp}`);

export const otpStore = {
  /** Starts the resend cooldown; returns the seconds left if one is already running. */
  async startCooldown(mobile: string): Promise<number | null> {
    const started = await kv().setIfAbsent(cooldownKey(mobile), '1', OTP_RESEND_SECONDS);
    return started ? null : ((await kv().ttl(cooldownKey(mobile))) ?? OTP_RESEND_SECONDS);
  },

  async save(mobile: string, otp: string): Promise<void> {
    const value: StoredOtp = { h: digest(mobile, otp), attempts: 0 };
    await kv().set(otpKey(mobile), JSON.stringify(value), OTP_TTL_SECONDS);
  },

  /**
   * `ok` consumes the code. A wrong code costs an attempt; after the last one the code is gone
   * (the next check reports `expired`).
   */
  async check(mobile: string, otp: string): Promise<{ result: 'ok' } | { result: 'expired' } | { result: 'wrong'; attemptsLeft: number }> {
    const key = otpKey(mobile);
    const raw = await kv().get(key);
    if (!raw) return { result: 'expired' };
    const stored = JSON.parse(raw) as StoredOtp;

    if (safeEqualHex(stored.h, digest(mobile, otp))) {
      await kv().del(key);
      return { result: 'ok' };
    }
    const attempts = stored.attempts + 1;
    const attemptsLeft = Math.max(0, OTP_MAX_ATTEMPTS - attempts);
    if (attemptsLeft === 0) {
      await kv().del(key);
    } else {
      const ttl = (await kv().ttl(key)) ?? 1;
      await kv().set(key, JSON.stringify({ ...stored, attempts }), Math.max(1, ttl));
    }
    return { result: 'wrong', attemptsLeft };
  },
};

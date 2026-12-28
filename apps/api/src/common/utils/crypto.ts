import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env';

export const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Keyed digest (HASH_SECRET) for values that must not be reversible or guessable: OTPs, identifiers in cache keys. */
export const hmacHex = (value: string): string => createHmac('sha256', env.HASH_SECRET).update(value).digest('hex');

export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

/** Uniform 6-digit numeric code (leading zeros allowed). */
export const randomOtp = (): string => randomInt(0, 1_000_000).toString().padStart(6, '0');

export function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { GOV_ID_PATTERNS } from '@fc/validation';
import type { GovIdType } from '@fc/contracts';
import { env } from '../../config/env';
import { hmacHex } from './crypto';

/** "2345 6789 0123" → "234567890123"; PAN / DL upper-cased. */
export const normalizeGovId = (value: string): string => value.replace(/\s/g, '').toUpperCase();

export const isValidGovId = (type: GovIdType, normalized: string): boolean => GOV_ID_PATTERNS[type].test(normalized);

/** Field-error key per ID type (validation namespace). */
export const GOV_ID_ERROR_KEY: Record<GovIdType, string> = { aadhaar: 'govId.aadhaar', pan: 'govId.pan', driving_licence: 'govId.dl' };

/** Keyed hash of type + number: finds duplicates (DUPLICATE_ID) without storing the number in the clear. */
export const govIdHash = (type: GovIdType, normalized: string): string => hmacHex(`gov-id:${type}:${normalized}`);

const KEY = () => Buffer.from(env.GOV_ID_ENCRYPTION_KEY, 'base64');

/** AES-256-GCM → "v1.<iv>.<tag>.<ciphertext>" (base64url). Only admins ever see the full number. */
export function encryptGovId(normalized: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY(), iv);
  const ct = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}

export function decryptGovId(stored: string): string {
  const [version, iv, tag, ct] = stored.split('.');
  if (version !== 'v1' || !iv || !tag || !ct) throw new Error('Unknown government ID ciphertext format');
  const decipher = createDecipheriv('aes-256-gcm', KEY(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}

/** Columns for users.government_id_* from a validated type + number. */
export function govIdColumns(type: GovIdType, normalized: string) {
  return {
    governmentIdType: type,
    governmentIdEncrypted: encryptGovId(normalized),
    governmentIdLast4: normalized.slice(-4),
    governmentIdHash: govIdHash(type, normalized),
  };
}

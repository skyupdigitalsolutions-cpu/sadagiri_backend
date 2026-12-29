import { z } from 'zod';
import { ACCOUNT_DOCUMENT_KINDS, type AccountDocumentKind } from '@fc/contracts';
import { mobileSchema } from '@fc/validation';
import { notFound } from './errors';

/** Account mobiles are Indian mobile numbers (+91, then 6–9 and nine digits; CHECK users_mobile_format). */
export const accountMobileSchema = mobileSchema.refine((v) => /^\+91[6-9]\d{9}$/.test(v), 'mobile.invalid');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

/** `:id` route parameter. Not a UUID → 404 like any other unknown id (never a validation error). */
export function idParam(params: Record<string, unknown>, name = 'id'): string {
  const v = params[name];
  if (!isUuid(v)) throw notFound();
  return v.toLowerCase();
}

/** `:kind` of …/documents/:kind: a known document kind, else 404 (like an unknown id). */
export function documentKindParam(params: Record<string, unknown>): AccountDocumentKind {
  const v = params.kind;
  if (typeof v !== 'string' || !(ACCOUNT_DOCUMENT_KINDS as readonly string[]).includes(v)) throw notFound();
  return v as AccountDocumentKind;
}

/** PageQuery (packages/contracts envelope.ts): page, limit (≤ 100), search, sort "field:asc|desc". */
export const pageQueryShape = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100, 'maxLength').default(''),
  sort: z
    .string()
    .regex(/^[A-Za-z]+:(asc|desc)$/)
    .optional(),
};

export interface Sort<F extends string> {
  field: F;
  dir: 'asc' | 'desc';
}

/** Parses "field:dir" against the fields the list supports; anything else → the default. */
export function sortOf<F extends string>(sort: string | undefined, allowed: readonly F[], fallback: Sort<F>): Sort<F> {
  const [field, dir] = (sort ?? '').split(':');
  return allowed.includes(field as F) && (dir === 'asc' || dir === 'desc') ? { field: field as F, dir } : fallback;
}

/** Optional "all" filter value → undefined. */
export const allOr = <T extends string>(values: readonly [T, ...T[]]) =>
  z
    .union([z.enum(values), z.literal('all'), z.literal('')])
    .optional()
    .transform((v) => (v === 'all' || v === '' ? undefined : v));

/** Digits only, for searching phone numbers stored as E.164. */
export const digitsOf = (s: string) => s.replace(/\D/g, '');

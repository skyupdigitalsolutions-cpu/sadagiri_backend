import type { z } from 'zod';
import { ERROR_CODES } from '@fc/contracts';
import validationEn from '@fc/localization/locales/en/validation.json' with { type: 'json' };
import { AppError } from './errors';

/** Every key of the `validation` namespace (e.g. "mobile.invalid", "password.same"). */
function flatten(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) =>
    v && typeof v === 'object' ? flatten(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`],
  );
}
export const VALIDATION_KEYS: ReadonlySet<string> = new Set(flatten(validationEn));
const CODES: ReadonlySet<string> = new Set(ERROR_CODES);

/**
 * Field-error values must be keys, never sentences. Shared schemas already use keys as messages; Zod's
 * own messages (wrong type, unknown enum …) are mapped to the closest key, or VALIDATION_ERROR.
 */
function keyFor(issue: z.core.$ZodIssue): string {
  if (VALIDATION_KEYS.has(issue.message) || CODES.has(issue.message)) return issue.message;
  if (issue.code === 'invalid_type' && issue.input === undefined) return 'required';
  if (issue.code === 'too_big') return 'maxLength';
  if (issue.code === 'too_small' && issue.minimum === 1) return 'required';
  return 'VALIDATION_ERROR';
}

export function toFieldErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const field = issue.path.length ? issue.path.map(String).join('.') : '_root';
    out[field] ??= keyFor(issue); // first problem per field wins
  }
  return out;
}

/** Parses or throws 400 VALIDATION_ERROR with fieldErrors. */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  throw new AppError('VALIDATION_ERROR', 'Request validation failed', { fieldErrors: toFieldErrors(result.error) });
}

/**
 * Parses the same input with two schemas (e.g. a shared form schema with refinements, which cannot be
 * extended, plus the server-only fields) and reports the field errors of both at once.
 */
export function parseBoth<A extends z.ZodType, B extends z.ZodType>(a: A, b: B, input: unknown): [z.output<A>, z.output<B>] {
  const ra = a.safeParse(input ?? {});
  const rb = b.safeParse(input ?? {});
  if (ra.success && rb.success) return [ra.data, rb.data];
  const fieldErrors = { ...(rb.success ? {} : toFieldErrors(rb.error)), ...(ra.success ? {} : toFieldErrors(ra.error)) };
  throw new AppError('VALIDATION_ERROR', 'Request validation failed', { fieldErrors });
}

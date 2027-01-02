import type { ErrorCode } from '@fc/contracts';
import { Prisma } from '../generated/prisma/client';

/** HTTP status for every error code the API sends (docs/api/README.md "Errors"). */
export const ERROR_STATUS: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  INVALID_CREDENTIALS: 401,
  PENDING_APPROVAL: 403,
  ACCOUNT_DEACTIVATED: 403,
  ACCOUNT_REJECTED: 403,
  ACCOUNT_LOCKED: 403,
  INVALID_OTP: 400,
  OTP_EXPIRED: 410,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  DUPLICATE_PATIENT: 409,
  DUPLICATE_MOBILE: 409,
  DUPLICATE_NAME: 409,
  FAMILY_LIMIT_REACHED: 409,
  VISIT_OVERLAP: 409,
  ALREADY_PROCESSED: 409,
  VERSION_CONFLICT: 409,
  PATIENT_LINKED: 409,
  DUPLICATE_EMAIL: 409,
  DUPLICATE_ID: 409,
  OTP_LIMIT: 429,
  INVALID_DATE_RANGE: 400,
  SAME_PASSWORD: 400,
  WRONG_PASSWORD: 400,
  ACCESS_REVOKED: 403,
  MAINTENANCE: 503,
  DUPLICATE_REGISTRATION: 409,
  VISIT_CLOSED: 409,
  APP_UPDATE_REQUIRED: 426,
  RATE_LIMITED: 429,
  DOCUMENTS_MISSING: 409,
  LOCATION_REQUIRED: 403,
  LOCATION_MOCKED: 403,
  LOCATION_INACCURATE: 403,
  LOCATION_NOT_LOCKED: 403,
  LOCATION_OUTSIDE: 403,
  // Client-side codes; the server only ever sends SERVER_ERROR of these.
  NETWORK_ERROR: 503,
  TIMEOUT: 504,
  SERVER_ERROR: 500,
  UNKNOWN: 500,
};

export interface AppErrorOptions {
  /** Request field → validation key (localization validation.json) or ERROR_CODES code. Never a sentence. */
  fieldErrors?: Record<string, string>;
  details?: Record<string, unknown>;
  /** Override the default status for the code (rare). */
  status?: number;
  /** Extra response headers, e.g. Retry-After. */
  headers?: Record<string, string>;
  cause?: unknown;
}

/**
 * The only error type services throw on purpose. `message` is for logs and API consumers;
 * the apps show their own translated text for `code`.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly fieldErrors?: Record<string, string>;
  readonly details?: Record<string, unknown>;
  readonly headers?: Record<string, string>;

  constructor(code: ErrorCode, message: string, opts: AppErrorOptions = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'AppError';
    this.code = code;
    this.status = opts.status ?? ERROR_STATUS[code];
    if (opts.fieldErrors) this.fieldErrors = opts.fieldErrors;
    if (opts.details) this.details = opts.details;
    if (opts.headers) this.headers = opts.headers;
  }
}

export const unauthorized = (message = 'Authentication required') => new AppError('UNAUTHORIZED', message);
export const forbidden = (message = 'You do not have permission to do this') => new AppError('FORBIDDEN', message);
/** Also used for "exists but outside the caller's scope", so existence is never leaked. */
export const notFound = (message = 'Not found') => new AppError('NOT_FOUND', message);

/** True for a unique-constraint violation (Prisma P2002), e.g. two registrations racing for one mobile. */
export function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * True for an exclusion-constraint violation (PostgreSQL 23P01), e.g. `visits_no_caretaker_overlap`.
 * Prisma has no dedicated code for it, so the error, its metadata and its causes are searched for the
 * SQLSTATE or the constraint name.
 */
export function isExclusionViolation(err: unknown, constraint?: string): boolean {
  const parts: string[] = [];
  let e: unknown = err;
  for (let depth = 0; depth < 4 && e instanceof Error; depth += 1) {
    parts.push(e.message);
    const { code, meta } = e as { code?: unknown; meta?: unknown };
    if (typeof code === 'string') parts.push(code);
    if (meta !== undefined) parts.push(JSON.stringify(meta));
    e = e.cause;
  }
  const text = parts.join(' ');
  return text.includes('23P01') || (constraint !== undefined && text.includes(constraint));
}

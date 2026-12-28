import type { ErrorCode } from './enums';

export interface Pagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface ApiSuccess<T> {
  success: true;
  data: T;
}

export interface ApiPage<T> {
  success: true;
  data: T[];
  pagination: Pagination;
}

/**
 * The backend sends the nested shape: { success: false, error: { code, message, fieldErrors?, details?, requestId } }.
 * Clients also accept the flat shape from the spec examples: { success: false, code, message, fieldErrors? }.
 * fieldErrors values are keys: a validation key (localization validation.json) or an ERROR_CODES code.
 */
export interface ApiErrorBody {
  success: false;
  code?: ErrorCode | string;
  message?: string;
  fieldErrors?: Record<string, string>;
  requestId?: string;
  error?: {
    code: ErrorCode | string;
    message: string;
    fieldErrors?: Record<string, string>;
    /** Extra data for some codes, e.g. INVALID_OTP → { attemptsLeft }. */
    details?: Record<string, unknown>;
    requestId?: string;
  };
}

export interface PageQuery {
  page?: number;
  limit?: number;
  search?: string;
  /** e.g. "name:asc" */
  sort?: string;
}

export interface Paged<T> {
  items: T[];
  pagination: Pagination;
}

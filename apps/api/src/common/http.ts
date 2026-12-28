import type { Response } from 'express';
import type { Pagination } from '@fc/contracts';

/** `{ success: true, data }`. `data` is always present: `null` for endpoints whose response is `void`. */
export function sendData<T>(res: Response, data: T, status = 200): void {
  res.status(status).json({ success: true, data: data === undefined ? null : data });
}

/** `{ success: true, data: items, pagination }` for `Paged<X>` responses. */
export function sendPage<T>(res: Response, items: T[], pagination: Pagination): void {
  res.status(200).json({ success: true, data: items, pagination });
}

export function pagination(page: number, limit: number, total: number): Pagination {
  return { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

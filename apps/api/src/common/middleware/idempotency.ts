import type { Request, RequestHandler, Response } from 'express';
import { getDb } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import { kv } from '../../infra/kv';
import { AppError } from '../errors';
import { logger } from '../logger';
import { hmacHex } from '../utils/crypto';

/** Stored responses are replayed for 24 h (spec; `idempotency_keys`). */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a key stays locked while its first request is running. */
const IN_FLIGHT_TTL_SECONDS = 60;
const KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
export const REPLAY_HEADER = 'Idempotent-Replayed';

export interface StoredResponse {
  key: string;
  userId: string | null;
  method: string;
  path: string;
  requestHash: string;
  statusCode: number;
  responseBody: unknown;
  createdAt: Date;
}

/** Persistence for stored responses (Prisma in the app, swapped in tests). */
export const idempotencyStore = {
  async find(key: string): Promise<StoredResponse | null> {
    return getDb().idempotencyKey.findUnique({ where: { key } });
  },
  async save(row: Omit<StoredResponse, 'createdAt'>): Promise<void> {
    await getDb().idempotencyKey.create({ data: { ...row, responseBody: row.responseBody as Prisma.InputJsonValue } });
  },
  async removeExpired(key: string, before: Date): Promise<void> {
    await getDb().idempotencyKey.deleteMany({ where: { key, createdAt: { lt: before } } });
  },
};

/** Responses worth replaying: successes and deterministic client errors. Not auth, rate limits or server errors. */
function storable(status: number): boolean {
  if (status >= 200 && status < 300) return true;
  return status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
}

/** Stable JSON (sorted keys) so the same body always hashes the same. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Keyed hash (the body can hold passwords): method, path, caller and body. */
const fingerprint = (req: Request, userId: string | null) => hmacHex(`idem\n${req.method}\n${req.originalUrl}\n${userId ?? '-'}\n${stable(req.body ?? null)}`);

/**
 * `Idempotency-Key` for endpoints marked `idempotent` in the contract (applied by ContractRouter).
 *
 * - No header → the request runs normally (the apps always send one on these endpoints).
 * - Same key, same caller and request within 24 h → the stored status and body are replayed, with
 *   `Idempotent-Replayed: true`; the action does not run again.
 * - Same key reused for a different request or by another caller → 409 CONFLICT.
 * - Same key while the first request is still running → 409 CONFLICT with details.inProgress (retry later).
 */
export const idempotency: RequestHandler = async (req, res, next) => {
  const key = req.get('idempotency-key');
  if (key === undefined) return next();
  if (!KEY_PATTERN.test(key)) {
    throw new AppError('VALIDATION_ERROR', 'Idempotency-Key must be 8–64 letters, digits, "-" or "_"', { details: { header: 'Idempotency-Key' } });
  }

  const userId = req.auth?.userId ?? null;
  const hash = fingerprint(req, userId);
  const cutoff = new Date(Date.now() - IDEMPOTENCY_TTL_MS);

  const existing = await idempotencyStore.find(key);
  if (existing && existing.createdAt >= cutoff) {
    if (existing.userId !== userId || existing.method !== req.method || existing.path !== req.originalUrl || existing.requestHash !== hash) {
      throw new AppError('CONFLICT', 'This Idempotency-Key was already used for a different request');
    }
    res.setHeader(REPLAY_HEADER, 'true');
    res.status(existing.statusCode).json(existing.responseBody);
    return;
  }
  if (existing) await idempotencyStore.removeExpired(key, cutoff);

  const lockKey = `fc:idem-lock:${hmacHex(key)}`;
  if (!(await kv().setIfAbsent(lockKey, '1', IN_FLIGHT_TTL_SECONDS))) {
    throw new AppError('CONFLICT', 'A request with this Idempotency-Key is still being processed', { details: { inProgress: true } });
  }

  captureAndStore(res, { key, userId, method: req.method, path: req.originalUrl, requestHash: hash }, lockKey);
  next();
};

function captureAndStore(res: Response, row: Omit<StoredResponse, 'statusCode' | 'responseBody' | 'createdAt'>, lockKey: string): void {
  let body: unknown;
  let captured = false;
  const json = res.json.bind(res);
  res.json = (payload: unknown) => {
    body = payload;
    captured = true;
    return json(payload);
  };

  const release = () => kv().del(lockKey).catch((err: unknown) => logger.warn({ err }, 'idempotency lock release failed'));
  res.once('finish', () => {
    if (!captured || !storable(res.statusCode)) {
      void release();
      return;
    }
    // The lock is held until the row exists, so a retry never slips in between and runs the action twice.
    idempotencyStore
      .save({ ...row, statusCode: res.statusCode, responseBody: body })
      .catch((err: unknown) => logger.error({ err, path: row.path }, 'could not store idempotent response'))
      .finally(() => void release());
  });
  res.once('close', () => {
    if (!res.writableFinished) void release();
  });
}

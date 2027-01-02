import type { RequestHandler } from 'express';
import { RateLimiterMemory, RateLimiterRedis, RateLimiterRes, type RateLimiterAbstract } from 'rate-limiter-flexible';
import type { ErrorCode } from '@fc/contracts';
import { getRedis } from '../../config/redis';
import { AppError } from '../errors';
import { logger } from '../logger';

export interface LimitOptions {
  /** Unique per limiter; becomes part of the Redis key (`fc:rate:<name>:<key>`). */
  name: string;
  points: number;
  durationSeconds: number;
  /** Code when exceeded (default RATE_LIMITED). */
  code?: ErrorCode;
  message?: string;
}

export interface Limiter {
  /** Counts one hit; throws 429 with Retry-After when the limit is exceeded. */
  consume(key: string): Promise<void>;
  /** Clears the counter for a key (e.g. after a successful sign-in). */
  reset(key: string): Promise<void>;
  /** Gives one hit back (a request that turned out to be a normal step, e.g. "send your location"). */
  refund(key: string): Promise<void>;
}

/** Redis-backed when REDIS_URL is set; in-memory (per process) otherwise. */
export function createLimiter(opts: LimitOptions): Limiter {
  let impl: RateLimiterAbstract | undefined;
  const get = () => {
    if (!impl) {
      const redis = getRedis();
      const base = { keyPrefix: `fc:rate:${opts.name}`, points: opts.points, duration: opts.durationSeconds };
      impl = redis
        ? new RateLimiterRedis({ ...base, storeClient: redis, insuranceLimiter: new RateLimiterMemory(base) })
        : new RateLimiterMemory(base);
    }
    return impl;
  };

  return {
    async consume(key) {
      try {
        await get().consume(key);
      } catch (err) {
        if (err instanceof RateLimiterRes) {
          const retryAfter = Math.max(1, Math.ceil(err.msBeforeNext / 1000));
          throw new AppError(opts.code ?? 'RATE_LIMITED', opts.message ?? 'Too many requests. Please try again later', {
            status: 429,
            headers: { 'Retry-After': String(retryAfter) },
            details: { retryAfter },
          });
        }
        // Limiter store failure: fail open rather than lock everyone out, but say so.
        logger.error({ err, limiter: opts.name }, 'rate limiter failed');
      }
    },
    async reset(key) {
      await get().delete(key).catch(() => undefined);
    },
    async refund(key) {
      await get().reward(key, 1).catch(() => undefined);
    },
  };
}

/** API-wide limit per client IP (spec: 1000 calls/min). */
const apiLimiter = createLimiter({ name: 'api', points: 1000, durationSeconds: 60 });

export const apiRateLimit: RequestHandler = async (req, _res, next) => {
  await apiLimiter.consume(req.ip ?? 'unknown');
  next();
};

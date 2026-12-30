import { Redis } from 'ioredis';
import { env } from './env';
import { logger } from '../common/logger';

/**
 * Redis is optional outside production. With no REDIS_URL the API uses in-memory fallbacks
 * (rate limiter, key-value store, Socket.IO single instance, in-process job queue), which only work
 * for a single API process.
 */
let client: Redis | null | undefined;

/**
 * Look up both IPv4 and IPv6 addresses for the Redis host. ioredis looks up IPv4 only by default, and private
 * networks such as Railway's (`redis.railway.internal`) may give the host an IPv6 address only.
 */
export const REDIS_DNS = { family: 0 } as const;

export function getRedis(): Redis | null {
  if (client !== undefined) return client;
  if (!env.REDIS_URL) {
    client = null;
    return client;
  }
  client = new Redis(env.REDIS_URL, { ...REDIS_DNS, maxRetriesPerRequest: 3, enableOfflineQueue: true, lazyConnect: false });
  client.on('error', (err) => logger.error({ err: err.message }, 'redis error'));
  client.on('ready', () => logger.info('redis connected'));
  return client;
}

/** A separate connection with BullMQ's required options (maxRetriesPerRequest: null). */
export function newRedisConnection(): Redis {
  if (!env.REDIS_URL) throw new Error('REDIS_URL is not set');
  return new Redis(env.REDIS_URL, { ...REDIS_DNS, maxRetriesPerRequest: null });
}

export async function disconnectRedis(): Promise<void> {
  if (client) await client.quit().catch(() => undefined);
  client = undefined;
}

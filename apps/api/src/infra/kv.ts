import { getRedis } from '../config/redis';

/**
 * Small key-value store with TTLs: Redis when configured, else process memory.
 * Holds only short-lived, non-authoritative data (OTP hashes, revoked session ids, used reset tokens).
 * Keys are prefixed `fc:` and never contain personal data (callers hash identifiers first).
 */
export interface KvStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Sets only if absent. Returns true when this call set it. */
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<void>;
  /** Remaining TTL in seconds, or null if the key does not exist. */
  ttl(key: string): Promise<number | null>;
}

class MemoryKv implements KvStore {
  private readonly data = new Map<string, { value: string; expiresAt: number }>();

  constructor() {
    // Sweep expired keys once a minute; unref so it never keeps the process alive.
    setInterval(() => {
      const now = Date.now();
      for (const [k, v] of this.data) if (v.expiresAt <= now) this.data.delete(k);
    }, 60_000).unref();
  }

  private live(key: string) {
    const entry = this.data.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.data.delete(key);
      return undefined;
    }
    return entry;
  }

  async get(key: string) {
    return this.live(key)?.value ?? null;
  }
  async set(key: string, value: string, ttlSeconds: number) {
    this.data.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }
  async setIfAbsent(key: string, value: string, ttlSeconds: number) {
    if (this.live(key)) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }
  async del(key: string) {
    this.data.delete(key);
  }
  async ttl(key: string) {
    const entry = this.live(key);
    return entry ? Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 1000)) : null;
  }
}

class RedisKv implements KvStore {
  constructor(private readonly redis: NonNullable<ReturnType<typeof getRedis>>) {}
  async get(key: string) {
    return this.redis.get(key);
  }
  async set(key: string, value: string, ttlSeconds: number) {
    await this.redis.set(key, value, 'EX', ttlSeconds);
  }
  async setIfAbsent(key: string, value: string, ttlSeconds: number) {
    return (await this.redis.set(key, value, 'EX', ttlSeconds, 'NX')) === 'OK';
  }
  async del(key: string) {
    await this.redis.del(key);
  }
  async ttl(key: string) {
    const t = await this.redis.ttl(key);
    return t < 0 ? null : t;
  }
}

let store: KvStore | undefined;

export function kv(): KvStore {
  if (!store) {
    const redis = getRedis();
    store = redis ? new RedisKv(redis) : new MemoryKv();
  }
  return store;
}

/** For tests. */
export function setKvStore(next: KvStore | undefined): void {
  store = next;
}

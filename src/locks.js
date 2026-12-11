import { randomUUID } from 'node:crypto';

/**
 * Exact Postgres advisory lock + two-phase journal SQL (NetSuite/Shopify Engine Spec §4.2).
 * Never hold a DB transaction open across the outbound Shopify HTTP call.
 */
export const POSTGRES_ADVISORY_SQL = {
  beginJournal: `
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_advisory_xact_lock(hashtextextended('shopify-refresh:' || $1, 0));
SELECT * FROM shop_token WHERE shop = $1 FOR UPDATE;
UPDATE shop_token
   SET inflight_refresh_token = refresh_token,
       inflight_started_at = now()
 WHERE shop = $1;
COMMIT;`,
  commitRefreshCas: `
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('shopify-refresh:' || $1, 0));
UPDATE shop_token
   SET access_token = $2,
       refresh_token = $3,
       expires_at = $4,
       refresh_expires_at = $5,
       generation = generation + 1,
       inflight_refresh_token = NULL,
       inflight_started_at = NULL,
       state = 'expiring'
 WHERE shop = $1 AND generation = $6;
COMMIT;`
};

/**
 * Redis distributed lock acquire + Lua compare-and-delete release script.
 * The Redis lock is a contention optimization; durable `generation` CAS is the safety guarantee.
 */
export const REDIS_LOCK_LUA = {
  acquireCommand: 'SET lock:refresh:{shop} {token} NX PX 15000',
  releaseScript: `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0`
};

/**
 * Pluggable in-process per-shop mutex for tests and single-node runners.
 */
export class InMemoryShopLock {
  constructor() {
    this.queues = new Map();
  }

  async withLock(shop, fn, { timeoutMs = 15000 } = {}) {
    const prev = this.queues.get(shop) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    this.queues.set(shop, tail);

    let timer;
    try {
      await Promise.race([
        prev,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Shop lock timeout for ${shop} after ${timeoutMs}ms`)),
            timeoutMs
          );
          timer.unref?.();
        })
      ]).finally(() => clearTimeout(timer));

      return await fn();
    } finally {
      release();
      if (this.queues.get(shop) === tail) {
        this.queues.delete(shop);
      }
    }
  }
}

/**
 * Redis NX + Lua compare-and-delete adapter (accepts any ioredis/node-redis-like client).
 */
export class RedisNxLuaLock {
  constructor(redisClient, { ttlMs = 15000, retryDelayMs = 40, maxWaitMs = 10000 } = {}) {
    this.redis = redisClient;
    this.ttlMs = ttlMs;
    this.retryDelayMs = retryDelayMs;
    this.maxWaitMs = maxWaitMs;
  }

  async withLock(shop, fn) {
    const key = `lock:refresh:${shop}`;
    const token = randomUUID();
    const deadline = Date.now() + this.maxWaitMs;

    while (true) {
      const ok = await this.redis.set(key, token, 'NX', 'PX', this.ttlMs);
      if (ok === 'OK' || ok === true) break;
      if (Date.now() >= deadline) {
        throw new Error(`Redis lock timeout acquiring ${key}`);
      }
      await new Promise((r) => setTimeout(r, this.retryDelayMs));
    }

    try {
      return await fn();
    } finally {
      await this.redis.eval(REDIS_LOCK_LUA.releaseScript, 1, key, token);
    }
  }
}

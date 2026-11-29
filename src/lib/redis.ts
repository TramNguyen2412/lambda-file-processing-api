import Redis from 'ioredis';
import { logger } from './logger';

export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, expiryMode: 'EX', time: number): Promise<unknown>;
  quit?(): Promise<unknown>;
}

let cachedRedis: RedisLike | null = null;
let overrideRedis: RedisLike | null = null;

/**
 * Override Redis client for local testing without ElastiCache.
 */
export function setRedisClientForTest(client: RedisLike | null): void {
  overrideRedis = client;
}

export function isRedisEnabled(): boolean {
  return Boolean(overrideRedis || process.env.REDIS_HOST);
}

function getRedisClient(): RedisLike | null {
  if (overrideRedis) return overrideRedis;
  const host = process.env.REDIS_HOST;
  if (!host) return null;

  if (!cachedRedis) {
    const port = Number(process.env.REDIS_PORT ?? '6379');
    const client = new Redis({
      host,
      port,
      connectTimeout: 1000,
      commandTimeout: 500,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      lazyConnect: false,
      ...(process.env.REDIS_TLS === 'true' ? { tls: {} } : {}),
    });
    client.on('error', (err) => {
      logger.warn('REDIS_CLIENT_ERROR', { error: err.message });
    });
    cachedRedis = client as unknown as RedisLike;
  }
  return cachedRedis;
}

/**
 * Read JSON from Redis with graceful fallback (returns null on error/timeout).
 */
export async function getRedisJson<T>(key: string): Promise<T | null> {
  const client = getRedisClient();
  if (!client) return null;
  try {
    const raw = await client.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch (err) {
    logger.warn('REDIS_GET_FALLBACK', {
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Write JSON to Redis with TTL (seconds) and graceful fallback (never throws).
 */
export async function setRedisJson(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
  const client = getRedisClient();
  if (!client) return false;
  try {
    await client.set(key, JSON.stringify(value), 'EX', Math.max(1, Math.trunc(ttlSeconds)));
    return true;
  } catch (err) {
    logger.warn('REDIS_SET_FALLBACK', {
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

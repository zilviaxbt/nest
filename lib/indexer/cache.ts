/**
 * Shared response cache: in-process L1 + optional Redis L2.
 * Single-flight coalesces concurrent misses for the same key.
 */

import { ensureRedis, isRedisConfigured } from "@/lib/redis";

const MAX_ENTRIES = 500;
const DEFAULT_TTL_MS = 60 * 1000;

const cache = new Map<string, { value: unknown; expires: number }>();
const inflight = new Map<string, Promise<unknown>>();

/** Evict expired entries, then oldest entries if still over limit. */
function evict(): void {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now > entry.expires) cache.delete(key);
  }

  if (cache.size > MAX_ENTRIES) {
    const excess = cache.size - MAX_ENTRIES;
    let removed = 0;
    for (const key of cache.keys()) {
      if (removed >= excess) break;
      cache.delete(key);
      removed++;
    }
  }
}

export function get<T>(key: string): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expires) {
    cache.delete(key);
    return undefined;
  }
  return entry.value as T;
}

export function set(key: string, value: unknown, ttlMs: number): void {
  if (cache.size >= MAX_ENTRIES) evict();
  cache.set(key, { value, expires: Date.now() + ttlMs });
}

export function invalidate(key: string): void {
  cache.delete(key);
  inflight.delete(key);
  if (isRedisConfigured()) {
    void ensureRedis().then((redis) => redis?.del(redisKey(key))).catch(() => undefined);
  }
}

export function invalidatePattern(prefix: string): void {
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
  // Redis SCAN-based pattern delete is intentionally skipped here — callers
  // should invalidate specific keys in hot paths.
}

function redisKey(key: string): string {
  return `cache:${key}`;
}

async function redisGet<T>(key: string): Promise<T | undefined> {
  if (!isRedisConfigured()) return undefined;
  const redis = await ensureRedis();
  if (!redis) return undefined;
  try {
    const raw = await redis.get(redisKey(key));
    if (raw == null) return undefined;
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

async function redisSet(key: string, value: unknown, ttlMs: number): Promise<void> {
  if (!isRedisConfigured()) return;
  const redis = await ensureRedis();
  if (!redis) return;
  try {
    const px = Math.max(1, Math.floor(ttlMs));
    await redis.set(redisKey(key), JSON.stringify(value), "PX", px);
  } catch {
    /* ignore — L1 still holds the value */
  }
}

export interface GetOrSetOptions {
  /**
   * Skip Redis L2 for this key. Meant for short-lived single-flight ("flight")
   * keys whose only job is coalescing concurrent misses in this process —
   * round-tripping those through Redis costs two commands per miss for a value
   * another instance will almost never reuse within its 5s TTL.
   */
  localOnly?: boolean;
}

/**
 * Cache-aside with Redis L2 and single-flight coalescing.
 * Empty arrays use a short TTL so transient upstream failures recover quickly.
 */
export async function getOrSet<T>(
  key: string,
  fn: () => Promise<T>,
  ttlMs = DEFAULT_TTL_MS,
  options?: GetOrSetOptions,
): Promise<T> {
  const localOnly = options?.localOnly === true;

  const local = get<T>(key);
  if (local !== undefined) return local;

  if (!localOnly) {
    const remote = await redisGet<T>(key);
    if (remote !== undefined) {
      // Short L1 so this process doesn't re-hit Redis every request.
      set(key, remote, Math.min(ttlMs, 5_000));
      return remote;
    }
  }

  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;

  const pending = (async () => {
    try {
      const value = await fn();
      const emptyArray = Array.isArray(value) && value.length === 0;
      const effectiveTtl = emptyArray ? Math.min(ttlMs, 5_000) : ttlMs;
      set(key, value, effectiveTtl);
      if (!localOnly) await redisSet(key, value, effectiveTtl);
      return value;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, pending);
  return pending;
}

/** Test helper. */
export function resetMemoryCache(): void {
  cache.clear();
  inflight.clear();
}

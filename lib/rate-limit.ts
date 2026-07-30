/**
 * Sliding-window rate limiter.
 *
 * Prefers Redis (shared across Next.js instances). Falls back to an in-memory
 * Map when Redis is unset or unreachable — fine for local/dev; production should
 * run Redis so limits are enforced cluster-wide.
 *
 * Returns true when the request is allowed.
 */

import { ensureRedis, isRedisConfigured } from "@/lib/redis";

const memoryBuckets = new Map<string, number[]>();

function memoryAllow(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const hits = (memoryBuckets.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    memoryBuckets.set(key, hits);
    return false;
  }
  hits.push(now);
  memoryBuckets.set(key, hits);
  return true;
}

async function redisAllow(key: string, limit: number, windowMs: number): Promise<boolean | null> {
  const redis = await ensureRedis();
  if (!redis) return null;

  const redisKey = `rl:${key}`;
  const now = Date.now();
  const windowStart = now - windowMs;
  const member = `${now}:${Math.random().toString(36).slice(2, 10)}`;

  try {
    // Atomic-ish pipeline: drop stale, count, add if under limit.
    const pipeline = redis.multi();
    pipeline.zremrangebyscore(redisKey, 0, windowStart);
    pipeline.zcard(redisKey);
    const results = await pipeline.exec();
    if (!results) return null;

    const count = Number(results[1]?.[1] ?? 0);
    if (count >= limit) {
      await redis.pexpire(redisKey, windowMs);
      return false;
    }

    await redis
      .multi()
      .zadd(redisKey, now, member)
      .pexpire(redisKey, windowMs)
      .exec();
    return true;
  } catch (err) {
    console.error("[rate-limit] redis error", err instanceof Error ? err.message : err);
    return null;
  }
}

export type RateLimitMode = "fail-open" | "fail-closed";

export interface RateLimitOptions {
  /**
   * When Redis is configured but unavailable:
   * - fail-open (default for reads): fall back to in-memory
   * - fail-closed (writes): deny the request
   */
  onRedisFailure?: RateLimitMode;
}

/**
 * Check/consume one unit of quota for `key`.
 * @returns true if allowed, false if limited
 */
export async function rateLimit(
  key: string,
  limit: number,
  windowMs: number,
  options: RateLimitOptions = {},
): Promise<boolean> {
  const onFailure = options.onRedisFailure ?? "fail-open";

  if (isRedisConfigured()) {
    const redisResult = await redisAllow(key, limit, windowMs);
    if (redisResult !== null) return redisResult;
    if (onFailure === "fail-closed") return false;
  }

  return memoryAllow(key, limit, windowMs);
}

/** Clear in-memory buckets (tests only). */
export function resetMemoryRateLimits(): void {
  memoryBuckets.clear();
}

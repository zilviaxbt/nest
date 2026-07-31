/**
 * Sliding-window rate limiter.
 *
 * Prefers Redis (shared across Next.js instances). Falls back to an in-memory
 * Map when Redis is unset or unreachable — fine for local/dev; production should
 * run Redis so limits are enforced cluster-wide. That map is capped and swept,
 * since anything reachable in fail-open mode can otherwise mint keys forever.
 *
 * Returns true when the request is allowed.
 */

import type Redis from "ioredis";
import { ensureRedis, isRedisConfigured } from "@/lib/redis";

interface MemoryBucket {
  hits: number[];
  /** Newest hit + window: past this every hit is stale and the key is dead. */
  expiresAt: number;
}

const memoryBuckets = new Map<string, MemoryBucket>();

/** Distinct keys held in memory. One spoofed IP per bucket adds one key. */
const MAX_MEMORY_BUCKETS = 5000;
const MEMORY_TRIM_TARGET = 4000;

function pruneMemory(now = Date.now()): void {
  if (memoryBuckets.size < MAX_MEMORY_BUCKETS) return;
  for (const [key, bucket] of memoryBuckets) {
    if (bucket.expiresAt <= now) memoryBuckets.delete(key);
  }
  if (memoryBuckets.size < MAX_MEMORY_BUCKETS) return;
  // Every window is still live, so drop the least recently active keys: a rotated
  // key is hit once and never again, while a real limiter is being topped up.
  const stalestFirst = [...memoryBuckets.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
  for (const [key] of stalestFirst.slice(0, memoryBuckets.size - MEMORY_TRIM_TARGET)) {
    memoryBuckets.delete(key);
  }
}

function memoryAllow(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const existing = memoryBuckets.get(key);
  const hits = (existing?.hits ?? []).filter((t) => now - t < windowMs);
  const allowed = hits.length < limit;
  if (allowed) hits.push(now);
  if (!existing) pruneMemory(now);
  memoryBuckets.set(key, { hits, expiresAt: (hits[hits.length - 1] ?? now) + windowMs });
  return allowed;
}

/**
 * Sliding-window check-and-consume in one atomic script. The previous
 * read-then-add pipeline pair raced under concurrency (every in-flight request
 * saw the same count and all were admitted); a single EVAL makes the
 * count + conditional add indivisible, so exactly `limit` requests pass per
 * window. Returns 1 when admitted, 0 when limited.
 */
const RATE_LIMIT_LUA = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, ARGV[1])
local allowed = 0
if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[2]) then
  redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
  allowed = 1
end
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return allowed
`;

/** ioredis client with our script attached via defineCommand (EVALSHA + auto-reload). */
type RateLimitRedis = Redis & {
  nestRateLimit?: (
    key: string,
    windowStart: number,
    limit: number,
    now: number,
    member: string,
    windowMs: number,
  ) => Promise<number>;
};

function rateLimitCommand(redis: Redis): NonNullable<RateLimitRedis["nestRateLimit"]> {
  const r = redis as RateLimitRedis;
  if (typeof r.nestRateLimit !== "function") {
    r.defineCommand("nestRateLimit", { numberOfKeys: 1, lua: RATE_LIMIT_LUA });
  }
  return r.nestRateLimit!.bind(r);
}

async function redisAllow(key: string, limit: number, windowMs: number): Promise<boolean | null> {
  const redis = await ensureRedis();
  if (!redis) return null;

  const redisKey = `rl:${key}`;
  const now = Date.now();
  const windowStart = now - windowMs;
  const member = `${now}:${Math.random().toString(36).slice(2, 10)}`;

  try {
    const allowed = await rateLimitCommand(redis)(
      redisKey,
      windowStart,
      limit,
      now,
      member,
      windowMs,
    );
    return allowed === 1;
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

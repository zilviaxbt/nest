/**
 * Shared Redis client for rate limiting, cache, and short-lived tokens.
 *
 * When REDIS_URL is unset or Redis is unreachable, callers should fall back to
 * in-memory behaviour (dev / single-instance). Production must set REDIS_URL.
 */

import Redis from "ioredis";

let client: Redis | null = null;
let initAttempted = false;
let lastErrorLoggedAt = 0;

function redisUrl(): string | undefined {
  const raw = process.env.REDIS_URL?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

/** True when REDIS_URL is configured (does not guarantee connectivity). */
export function isRedisConfigured(): boolean {
  return Boolean(redisUrl());
}

/**
 * Lazily create the client. Returns null when Redis is not configured.
 * Safe to call on every request.
 */
export function getRedis(): Redis | null {
  if (client) return client;
  if (initAttempted) return null;

  const url = redisUrl();
  if (!url) return null;

  initAttempted = true;
  try {
    const redis = new Redis(url, {
      maxRetriesPerRequest: 1,
      enableReadyCheck: true,
      lazyConnect: true,
      retryStrategy: (times) => (times > 3 ? null : Math.min(times * 200, 1000)),
    });

    redis.on("error", (err) => {
      const now = Date.now();
      if (now - lastErrorLoggedAt > 30_000) {
        lastErrorLoggedAt = now;
        console.error("[redis] client error", err instanceof Error ? err.message : err);
      }
    });

    client = redis;
    return client;
  } catch (err) {
    console.error("[redis] failed to init", err instanceof Error ? err.message : err);
    return null;
  }
}

/** Await a usable Redis connection, or null if unavailable. */
export async function ensureRedis(): Promise<Redis | null> {
  const redis = getRedis();
  if (!redis) return null;
  // Fast path: an established connection needs no PING round-trip — this runs on
  // every cached read/rate-limit check, so the extra RTT was pure overhead.
  if (redis.status === "ready") return redis;
  try {
    if (redis.status === "wait" || redis.status === "end" || redis.status === "close") {
      await redis.connect();
    }
    // "connecting" / "reconnect" — wait briefly for ready via ping retry.
    await redis.ping();
    return redis;
  } catch {
    return null;
  }
}

/** Test helper / graceful shutdown. */
export async function closeRedis(): Promise<void> {
  if (!client) return;
  const c = client;
  client = null;
  initAttempted = false;
  try {
    await c.quit();
  } catch {
    c.disconnect();
  }
}

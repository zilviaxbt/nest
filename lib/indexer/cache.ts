/**
 * In-memory cache with TTL. Replace with Redis for multi-instance.
 */

const cache = new Map<string, { value: unknown; expires: number }>();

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
  cache.set(key, { value, expires: Date.now() + ttlMs });
}

export function invalidate(key: string): void {
  cache.delete(key);
}

export function invalidatePattern(prefix: string): void {
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}

const DEFAULT_TTL_MS = 60 * 1000; // 1 min

export async function getOrSet<T>(
  key: string,
  fn: () => Promise<T>,
  ttlMs = DEFAULT_TTL_MS
): Promise<T> {
  const hit = get<T>(key);
  if (hit !== undefined) return hit;
  const value = await fn();
  set(key, value, ttlMs);
  return value;
}

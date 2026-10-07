import { BoundedTtlCache } from "./boundedTtlCache";

/**
 * A {@link BoundedTtlCache} whose misses are single-flight: concurrent lookups
 * of one key that all miss share ONE load instead of each running their own.
 * Built for request-path caches that many viewers poll at once — every poller
 * inside the TTL is served the one result, and every poller that arrives
 * while it is being computed awaits that computation. The herd it prevents is
 * the one that defeated the pairs-by-token cache until #71
 * (PgPairRepository.listByToken): a cold key under concurrent load misses
 * once per caller, not once per TTL, unless the misses join each other.
 *
 * A failed load is never cached: every joiner receives the rejection, the
 * in-flight slot is cleared, and the next lookup retries fresh. `undefined`
 * is never cached either (the underlying cache cannot tell it from a miss),
 * so a "not found" answer is re-checked on the next request and a row that
 * appears a moment later is served at once.
 *
 * Values are shared between callers: treat them as immutable.
 */
export class SingleFlightTtlCache<K, V> {
  private readonly cache: BoundedTtlCache<K, V>;
  private readonly inflight = new Map<K, Promise<V>>();

  constructor(
    maxEntries: number,
    ttlMs: number,
    // Read through a closure (not a captured `Date.now`) so a test that
    // spies on Date.now moves this cache's clock too.
    now: () => number = () => Date.now(),
  ) {
    this.cache = new BoundedTtlCache<K, V>(maxEntries, ttlMs, now);
  }

  /** The fresh cached value for `key`, else the result of `load()` — shared with every concurrent miss. */
  get(key: K, load: () => Promise<V>): Promise<V> {
    const hit = this.cache.get(key);
    if (hit !== undefined) return Promise.resolve(hit);
    const pending = this.inflight.get(key);
    if (pending) return pending;
    // load() starts on a microtask, after the slot below is registered, so a
    // synchronous throw still lands as a rejection the finally cleans up.
    const fetch: Promise<V> = Promise.resolve()
      .then(load)
      .then((value) => {
        if (value !== undefined) this.cache.set(key, value);
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === fetch) this.inflight.delete(key);
      });
    this.inflight.set(key, fetch);
    return fetch;
  }

  get size(): number {
    return this.cache.size;
  }
}

/**
 * A TTL cache with a hard entry cap that evicts the OLDEST entries one at a
 * time instead of wiping itself when full.
 *
 * WHY (2026-10-05): PgPairRepository.listByToken cached pairs-by-token in a
 * plain Map and called `clear()` whenever it reached 4,096 entries. The
 * two-hop price router walks every counterparty of every hub token it meets,
 * so a single 5s window touches far more than 4,096 distinct tokens: the map
 * filled and wiped itself continuously, the hot hub entries never survived,
 * and the "cached" read ran 5.88 BILLION times between 2026-09-03 and
 * 2026-10-05 (~2.6 Postgres cores around the clock, ~1,300 calls/s measured
 * live). Evicting oldest-first keeps the hubs resident while the long tail
 * cycles through.
 *
 * Least-recently-used: both a hit and a `set` move the entry to the back of
 * the eviction line, so a hub that is read constantly is never the next
 * victim even if it is only re-fetched once per TTL. Expiry is checked on
 * read; stale entries are dropped lazily.
 */
export class BoundedTtlCache<K, V> {
  private readonly map = new Map<K, { value: V; at: number }>();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!(maxEntries >= 1)) throw new Error("BoundedTtlCache: maxEntries must be >= 1");
    if (!(ttlMs > 0)) throw new Error("BoundedTtlCache: ttlMs must be > 0");
  }

  /** The cached value when present and fresh; undefined otherwise. */
  get(key: K): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (this.now() - hit.at >= this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    // A hit is a use: move to the back of the eviction line (TTL unchanged).
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key: K, value: V): void {
    // Delete first so a refreshed key moves to the back of the eviction line.
    this.map.delete(key);
    this.map.set(key, { value, at: this.now() });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }
}

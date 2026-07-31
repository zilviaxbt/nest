/**
 * How long cached price fields (USD price, %24h change) stay fresh in the
 * client-side module caches. Token images are immortal and never expire.
 */
export const PRICE_STALE_MS = 60_000;

/**
 * True when a price-bearing cache entry needs a refetch.
 *
 * `fetchedAtMs` is the last time the entry's price data was fetched or seeded
 * (pool hydration counts); `undefined` means it never was. Without this
 * predicate the write-once caches froze prices at first paint forever.
 */
export function isPriceStale(
  fetchedAtMs: number | undefined,
  nowMs: number,
  ttlMs: number = PRICE_STALE_MS,
): boolean {
  if (fetchedAtMs == null) return true;
  return nowMs - fetchedAtMs >= ttlMs;
}

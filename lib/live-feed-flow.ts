/** Rows the Live Feed table renders — the fetch never needs fewer than this. */
export const LIVE_FEED_TABLE_LIMIT = 100;

/**
 * Hard fetch cap — mirrors the zod max in `app/api/live-trades/route.ts` and
 * the backend `/trades` limit cap (both 1,000, down from the old 5,000 rows
 * that produced multi-MB payloads every poll).
 */
export const LIVE_FEED_MAX_FETCH = 1_000;

/**
 * How many trades to fetch for a given flow-bar window. The table always shows
 * the newest {@link LIVE_FEED_TABLE_LIMIT} rows, which also cover the short
 * windows; longer windows need more history for the buy/sell flow stats but
 * never more than {@link LIVE_FEED_MAX_FETCH}. Wide windows can undercount on
 * a very busy day — that is the accepted trade-off for not shipping megabytes
 * of JSON every 10 seconds.
 */
export function flowFetchLimit(windowMs: number): number {
  if (windowMs <= 60_000) return LIVE_FEED_TABLE_LIMIT; // 10S / 1M
  if (windowMs <= 300_000) return 200; // 5M
  if (windowMs <= 900_000) return 300; // 15M
  if (windowMs <= 1_800_000) return 400; // 30M
  if (windowMs <= 3_600_000) return 500; // 1H
  if (windowMs <= 14_400_000) return 750; // 4H
  return LIVE_FEED_MAX_FETCH; // 24H
}

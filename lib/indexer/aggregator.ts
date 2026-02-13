/**
 * Candle aggregation from fact_dex_price or raw trades.
 * Used by API routes and optionally by a background indexer.
 */

import type { Candle } from "@/lib/types";

export type DexPriceRow = {
  observed_at: string;
  pool_name: string;
  token0_usd: string | null;
  token1_usd: string | null;
};

/** Aggregate minute rows into OHLCV by interval (seconds) */
export function aggregateCandles(
  rows: DexPriceRow[],
  intervalSeconds: number,
  priceKey: "token0_usd" | "token1_usd" = "token0_usd"
): Candle[] {
  if (rows.length === 0) return [];
  const sorted = [...rows].sort(
    (a, b) =>
      new Date(a.observed_at).getTime() - new Date(b.observed_at).getTime()
  );
  const buckets = new Map<
    number,
    { open: number; high: number; low: number; close: number; volume: number }
  >();
  for (const r of sorted) {
    const t = new Date(r.observed_at).getTime() / 1000;
    const bucket = Math.floor(t / intervalSeconds) * intervalSeconds;
    const price = parseFloat((r as Record<string, string | null>)[priceKey] ?? "0") || 0;
    let b = buckets.get(bucket);
    if (!b) {
      b = { open: price, high: price, low: price, close: price, volume: 0 };
      buckets.set(bucket, b);
    }
    b.close = price;
    if (price > b.high) b.high = price;
    if (price < b.low) b.low = price;
  }
  return Array.from(buckets.entries())
    .map(([time, b]) => ({
      time,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
    }))
    .sort((a, b) => a.time - b.time);
}

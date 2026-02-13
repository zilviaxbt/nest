import { describe, it, expect } from "vitest";
import { aggregateCandles } from "./aggregator";
import type { DexPriceRow } from "./aggregator";

describe("aggregateCandles", () => {
  it("returns empty array for no rows", () => {
    expect(aggregateCandles([], 60)).toEqual([]);
  });

  it("aggregates minute rows into 1h candles", () => {
    const rows: DexPriceRow[] = [
      { observed_at: "2025-01-01T00:00:00Z", pool_name: "p", token0_usd: "1", token1_usd: null },
      { observed_at: "2025-01-01T00:30:00Z", pool_name: "p", token0_usd: "1.5", token1_usd: null },
      { observed_at: "2025-01-01T00:45:00Z", pool_name: "p", token0_usd: "1.2", token1_usd: null },
    ];
    const candles = aggregateCandles(rows, 3600, "token0_usd");
    expect(candles).toHaveLength(1);
    expect(candles[0]).toMatchObject({
      time: 1735689600, // 2025-01-01 00:00 UTC in seconds
      open: 1,
      high: 1.5,
      low: 1,
      close: 1.2,
      volume: 0,
    });
  });

  it("produces multiple buckets for multiple hours", () => {
    const rows: DexPriceRow[] = [
      { observed_at: "2025-01-01T00:00:00Z", pool_name: "p", token0_usd: "10", token1_usd: null },
      { observed_at: "2025-01-01T01:00:00Z", pool_name: "p", token0_usd: "20", token1_usd: null },
    ];
    const candles = aggregateCandles(rows, 3600, "token0_usd");
    expect(candles).toHaveLength(2);
    expect(candles[0].open).toBe(10);
    expect(candles[0].close).toBe(10);
    expect(candles[1].open).toBe(20);
    expect(candles[1].close).toBe(20);
  });
});

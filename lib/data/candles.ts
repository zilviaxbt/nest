import { galascope } from "./galascope";
import type { Candle } from "@/lib/types";
import { aggregateCandles } from "@/lib/indexer/aggregator";
import type { DexPriceRow } from "@/lib/indexer/aggregator";

/** Dispatcher buckets: 30m, 1h, 4h, 1d. Map our intervals to nearest. */
export function intervalToDispatcherBucket(
  interval: "1m" | "5m" | "1h" | "1d"
): "30m" | "1h" | "4h" | "1d" {
  if (interval === "1h") return "1h";
  if (interval === "1d") return "1d";
  return "30m";
}

/** Fetch candles via website_pool_candles_dispatcher (OHLCV by pool_hash + bucket). */
export async function fetchCandlesByPoolHash(
  poolHash: string,
  bucket: "30m" | "1h" | "4h" | "1d",
  limit = 200
): Promise<Candle[]> {
  const raw = await galascope.rpc<unknown[]>(
    "website_pool_candles_dispatcher",
    { pool_hash: poolHash, bucket },
    `0-${limit - 1}`
  );
  if (!Array.isArray(raw)) return [];
  return raw.map((row) => {
    const r = row as Record<string, unknown>;
    const ts = r.ts_bucket != null ? new Date(String(r.ts_bucket)).getTime() / 1000 : 0;
    return {
      time: Math.floor(ts),
      open: Number(r.open ?? 0),
      high: Number(r.high ?? 0),
      low: Number(r.low ?? 0),
      close: Number(r.close ?? 0),
      volume: r.volume != null ? Number(r.volume) : undefined,
    };
  });
}

/** Fetch minute-level price snapshots for a pool (fact_dex_price) */
export async function fetchDexPrices(
  poolName: string,
  limit = 500,
  order: "asc" | "desc" = "desc"
): Promise<DexPriceRow[]> {
  const search: Record<string, string> = {
    pool_name: `eq.${poolName}`,
    order: `observed_at.${order}`,
  };
  const raw = await galascope.getTable<unknown>(
    "fact_dex_price",
    search,
    `0-${limit - 1}`
  );
  return raw as DexPriceRow[];
}

/** Fetch candles: use dispatcher when poolHash provided, else aggregate from fact_dex_price. */
export async function fetchCandles(
  poolName: string,
  interval: "1m" | "5m" | "1h" | "1d",
  limit = 500,
  poolHash?: string | null
): Promise<Candle[]> {
  const bucket = intervalToDispatcherBucket(interval);
  if (poolHash) {
    try {
      const candles = await fetchCandlesByPoolHash(poolHash, bucket, limit);
      if (candles.length > 0) return candles;
    } catch {
      // fallback to aggregation
    }
  }
  const intervalSeconds =
    interval === "1m"
      ? 60
      : interval === "5m"
        ? 300
        : interval === "1h"
          ? 3600
          : 86400;
  const rows = await fetchDexPrices(poolName, limit * 2, "asc");
  return aggregateCandles(rows, intervalSeconds);
}

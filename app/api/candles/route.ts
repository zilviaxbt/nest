import { NextRequest } from "next/server";
import { fetchCandles, fetchCandlesByPoolHash, intervalToDispatcherBucket } from "@/lib/data/candles";
import { fetchPoolByPoolName } from "@/lib/data/pools";
import { candleListSchema } from "@/lib/types";
import type { Candle } from "@/lib/types";
import { z } from "zod";

const querySchema = z.object({
  pool: z.string().min(1),
  interval: z.enum(["1m", "5m", "1h", "1d"]).default("1h"),
  limit: z.coerce.number().min(1).max(1000).optional(),
});

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = request.nextUrl;
    const q = querySchema.safeParse({
      pool: searchParams.get("pool"),
      interval: searchParams.get("interval") ?? "1h",
      limit: searchParams.get("limit"),
    });
    if (!q.success) {
      return Response.json(
        { error: "Missing or invalid pool/interval" },
        { status: 400 }
      );
    }
    const pool = await fetchPoolByPoolName(q.data.pool);
    const poolHash = pool?.pool_hash ?? null;
    const limit = q.data.limit ?? 500;

    let candles = await fetchCandles(
      q.data.pool,
      q.data.interval,
      limit,
      poolHash
    );

    // For sub-daily intervals, backfill with daily candles to extend history
    if (q.data.interval !== "1d" && poolHash && candles.length > 0) {
      try {
        const dailyCandles = await fetchCandlesByPoolHash(poolHash, "1d", 500);
        if (dailyCandles.length > 0) {
          // Find the earliest timestamp in the detailed candles
          const earliestDetailed = Math.min(...candles.map((c) => c.time));
          // Filter daily candles that are BEFORE the detailed data starts
          const historicalDaily = dailyCandles.filter((d) => d.time < earliestDetailed);
          if (historicalDaily.length > 0) {
            // Prepend historical daily candles to the detailed candles
            candles = [...historicalDaily, ...candles];
          }
        }
      } catch {
        // non-critical: just use what we have
      }
    }

    // Deduplicate by time (keep last occurrence = more detailed)
    const seen = new Map<number, Candle>();
    for (const c of candles) {
      seen.set(c.time, c);
    }
    const deduped = Array.from(seen.values()).sort((a, b) => a.time - b.time);

    const out = candleListSchema.safeParse(deduped);
    return Response.json(out.success ? out.data : []);
  } catch (e) {
    console.error("GET /api/candles", e);
    return Response.json(
      { error: e instanceof Error ? e.message : "Server error" },
      { status: 500 }
    );
  }
}

import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";

const querySchema = z.object({
  pool: z.string().min(1),
  interval: z.enum(["1m", "5m", "15m", "1h", "4h", "1d"]).default("1h"),
  limit: z.coerce.number().int().min(1).max(1000).optional().default(200),
  from: z.coerce.number().int().positive().optional(),
  to: z.coerce.number().int().positive().optional(),
});

export async function GET(request: NextRequest) {
  try {
    // A single sparkline table is 24 series (/defi Pools, then 24 more on
    // Tokens), so one honest page view used to spend 40% of a 60/min budget and
    // a reload pushed the rest into 429s — the DeFi chart column rendered
    // blank. Reads are cheap: 30s server cache plus a public CDN cache below.
    const limited = await enforceRateLimit(request, "candles", 240);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      pool: searchParams.get("pool") ?? "",
      interval: searchParams.get("interval") ?? "1h",
      limit: searchParams.get("limit") ?? undefined,
      from: searchParams.get("from") ?? undefined,
      to: searchParams.get("to") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const { pool, interval, limit, from, to } = parsed.data;
    const live = request.nextUrl.searchParams.get("live") === "1";
    const cacheKey = `candles:${pool}:${interval}:${limit}:${from ?? ""}:${to ?? ""}`;
    const candles = live
      ? await getServices().candles.fetchCandles({ poolId: pool, interval, limit, from, to })
      : await getOrSet(
          cacheKey,
          () =>
            getServices().candles.fetchCandles({
              poolId: pool,
              interval,
              limit,
              from,
              to,
            }),
          30_000,
        );
    // Don't keep empty results cached (often a transient upstream 429)
    if (!Array.isArray(candles) || candles.length === 0) {
      const { invalidate } = await import("@/lib/indexer/cache");
      invalidate(cacheKey);
    }
    const { publicCache, privateNoStore } = await import("@/lib/http/cache-headers");
    return Response.json(candles, {
      headers: live ? privateNoStore() : publicCache(30, 60),
    });
  } catch (e) {
    console.error("GET /api/candles", e);
    return apiError(e);
  }
}

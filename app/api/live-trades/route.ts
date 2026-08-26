import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";
import { MIN_USD_STEPS } from "@/lib/live-feed-flow";

const querySchema = z.object({
  // Cap matches the backend /trades limit — 5,000-row responses were multi-MB
  // payloads fetched every poll by the Live Feed.
  limit: z.coerce.number().int().min(1).max(1000).optional().default(100),
  sinceHours: z.coerce.number().positive().max(48).optional(),
  // Live Feed dust floor. Constrained to the offered steps rather than left
  // open: every distinct value is its own cache entry, and an open number would
  // let a caller shard the cache into uselessness one cent at a time.
  //
  // `.catch` keeps a bad floor local. Without it an unrecognised value fails the
  // whole object, and the all-or-nothing fallback below would quietly drop a
  // perfectly good `limit` and `sinceHours` along with it.
  minUsd: z.coerce
    .number()
    .refine((v) => MIN_USD_STEPS.includes(v))
    .optional()
    .catch(undefined),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "live-trades", 120);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      limit: searchParams.get("limit") ?? undefined,
      sinceHours: searchParams.get("sinceHours") ?? undefined,
      minUsd: searchParams.get("minUsd") ?? undefined,
    });
    const limit = parsed.success ? parsed.data.limit : 100;
    const sinceHours = parsed.success ? parsed.data.sinceHours : undefined;
    const minUsd = parsed.success ? parsed.data.minUsd : undefined;
    // The floor changes which rows come back, so it has to key the cache — the
    // unfiltered feed and a $1,000 feed are different answers to the same path.
    const cacheKey = [
      "live-trades",
      limit,
      sinceHours != null ? `since${sinceHours}` : "",
      minUsd != null ? `min${minUsd}` : "",
    ]
      .filter(Boolean)
      .join(":");

    const trades = await getOrSet(
      cacheKey,
      () => getServices().trades.fetchRecentTrades(limit, sinceHours, minUsd),
      5_000
    );
    return Response.json(trades, { headers: publicCache(5, 15) });
  } catch (e) {
    console.error("GET /api/live-trades", e);
    return apiError(e);
  }
}

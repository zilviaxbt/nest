import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";

const querySchema = z.object({
  // Cap matches the backend /trades limit — 5,000-row responses were multi-MB
  // payloads fetched every poll by the Live Feed.
  limit: z.coerce.number().int().min(1).max(1000).optional().default(100),
  sinceHours: z.coerce.number().positive().max(48).optional(),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "live-trades", 120);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      limit: searchParams.get("limit") ?? undefined,
      sinceHours: searchParams.get("sinceHours") ?? undefined,
    });
    const limit = parsed.success ? parsed.data.limit : 100;
    const sinceHours = parsed.success ? parsed.data.sinceHours : undefined;
    const cacheKey =
      sinceHours != null
        ? `live-trades:${limit}:since${sinceHours}`
        : `live-trades:${limit}`;

    const trades = await getOrSet(
      cacheKey,
      () => getServices().trades.fetchRecentTrades(limit, sinceHours),
      5_000
    );
    return Response.json(trades, { headers: publicCache(5, 15) });
  } catch (e) {
    console.error("GET /api/live-trades", e);
    return apiError(e);
  }
}

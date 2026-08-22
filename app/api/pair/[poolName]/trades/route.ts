import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";
import { decodePoolNameFromUrl } from "@/lib/utils";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ poolName: string }> }
) {
  try {
    // A 16-pane multichart polls this every 5s per pane (~192/min — hence the
    // 300 limit), plus every pair-page viewer of the same pool. Single-flight
    // cached at half the poll cadence: each 5s tick still lands within one TTL
    // of fresh, while N viewers of a hot pair collapse to ~2 backend reads per
    // tick instead of N. Response body is unchanged from the uncached era.
    const limited = await enforceRateLimit(request, "pair-trades", 300);
    if (limited) return limited;

    const { poolName } = await context.params;
    const decoded = decodePoolNameFromUrl(poolName);
    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      limit: searchParams.get("limit") ?? undefined,
    });
    const limit = parsed.success ? parsed.data.limit : 50;
    const trades = await getOrSet(
      `pair-trades:${decoded}:${limit}`,
      () => getServices().trades.fetchPoolTrades(decoded, limit),
      2_500
    );
    return Response.json(trades);
  } catch (e) {
    console.error("GET /api/pair/[poolName]/trades", e);
    return apiError(e);
  }
}

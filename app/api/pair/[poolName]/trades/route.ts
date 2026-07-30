import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { decodePoolNameFromUrl } from "@/lib/utils";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ poolName: string }> }
) {
  try {
    // Uncached feed: a 16-pane multichart polls it every 5s per pane (~192/min).
    const limited = await enforceRateLimit(request, "pair-trades", 300);
    if (limited) return limited;

    const { poolName } = await context.params;
    const decoded = decodePoolNameFromUrl(poolName);
    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      limit: searchParams.get("limit") ?? undefined,
    });
    const limit = parsed.success ? parsed.data.limit : 50;
    const trades = await getServices().trades.fetchPoolTrades(decoded, limit);
    return Response.json(trades);
  } catch (e) {
    console.error("GET /api/pair/[poolName]/trades", e);
    return apiError(e);
  }
}

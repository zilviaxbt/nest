import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

const querySchema = z.object({
  since: z.string().optional().default("24h"),
  limit: z.coerce.number().int().min(1).max(500).optional().default(200),
  direction: z.enum(["in", "out"]).optional(),
});

function parseSinceHours(since: string): number {
  const m = since.match(/^(\d+)h$/i);
  if (m) return Math.min(Math.max(Number(m[1]), 1), 24);
  return 24;
}

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "bridge-transactions", 60);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      since: searchParams.get("since") ?? "24h",
      limit: searchParams.get("limit") ?? undefined,
      direction: searchParams.get("direction") ?? undefined,
    });
    const opts = parsed.success
      ? parsed.data
      : { since: "24h", limit: 200, direction: undefined as undefined };
    const txs = await getServices().bridge.fetchBridgeTransactions(
      parseSinceHours(opts.since),
      opts.limit,
      opts.direction
    );
    return Response.json(txs, {
      headers: {
        "Cache-Control": "public, s-maxage=15, stale-while-revalidate=30",
      },
    });
  } catch (e) {
    console.error("GET /api/bridge-transactions", e);
    return apiError(e);
  }
}

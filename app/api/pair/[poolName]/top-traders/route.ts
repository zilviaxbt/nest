import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { NestIndexer } from "@/blockchain/adapters/nest-indexer";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { decodePoolNameFromUrl } from "@/lib/utils";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  sort: z.enum(["volume", "net"]).optional().default("volume"),
});

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ poolName: string }> },
) {
  try {
    const limited = await enforceRateLimit(request, "pair-top-traders", 60);
    if (limited) return limited;

    const { poolName } = await context.params;
    const decoded = decodePoolNameFromUrl(poolName);
    const parsed = querySchema.safeParse({
      limit: request.nextUrl.searchParams.get("limit") ?? undefined,
      sort: request.nextUrl.searchParams.get("sort") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json({ error: "Invalid parameters" }, { status: 400 });
    }
    const indexer = getServices().indexer;
    if (!(indexer instanceof NestIndexer)) {
      return Response.json([]);
    }
    const rows = await indexer.fetchTopTraders(
      decoded,
      parsed.data.limit,
      parsed.data.sort,
    );
    return Response.json(rows);
  } catch (e) {
    console.error("GET /api/pair/[poolName]/top-traders", e);
    return apiError(e);
  }
}

import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { NestIndexer } from "@/blockchain/adapters/nest-indexer";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

const querySchema = z.object({
  address: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  limit: z.coerce.number().int().min(1).max(1000).optional().default(200),
  before: z.coerce.number().int().positive().optional(),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "wallet-dex-trades", 60);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      address: searchParams.get("address") ?? "",
      limit: searchParams.get("limit") ?? undefined,
      before: searchParams.get("before") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json({ error: "Invalid parameters" }, { status: 400 });
    }
    const indexer = getServices().indexer;
    if (!(indexer instanceof NestIndexer)) {
      return Response.json([]);
    }
    const trades = await indexer.fetchWalletTrades(
      parsed.data.address,
      parsed.data.limit,
      parsed.data.before,
    );
    return Response.json(trades);
  } catch (e) {
    console.error("GET /api/wallet-dex-trades", e);
    return apiError(e);
  }
}

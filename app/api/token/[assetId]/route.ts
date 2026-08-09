import { NextRequest } from "next/server";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { getOrSet } from "@/lib/indexer/cache";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ assetId: string }> }
) {
  try {
    const limited = await enforceRateLimit(request, "token-detail", 240);
    if (limited) return limited;

    const { assetId } = await context.params;
    const decoded = decodeURIComponent(assetId);
    const addrKey = decoded.toLowerCase();
    const payload = await getOrSet(
      `token-detail:${addrKey}`,
      async () => {
        const { tokens, pools } = getServices();
        const token = await tokens.getToken(decoded);
        if (!token) return null;
        const addr = (token.address || decoded).toLowerCase();
        const related = await pools.fetchPools({
          limit: 100,
          token0: addr,
          order: "liquidity",
        });
        return {
          token: {
            asset_id: token.address || decoded,
            asset_address: token.address,
            asset_type: token.symbol,
            asset_collection: token.name,
            asset_image: token.image ?? null,
            supply: token.totalSupply ?? null,
          },
          pools: related,
        };
      },
      15_000,
    );
    if (!payload) {
      return Response.json({ error: "Token not found" }, { status: 404 });
    }
    return Response.json(payload, { headers: publicCache(15, 30) });
  } catch (e) {
    console.error("GET /api/token/[assetId]", e);
    return apiError(e);
  }
}

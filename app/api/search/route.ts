import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";

const querySchema = z.object({
  q: z.string().min(1).max(200),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "search", 60);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({ q: searchParams.get("q") ?? "" });
    if (!parsed.success) {
      return Response.json({ pools: [], tokens: [] });
    }
    const q = parsed.data.q.trim();
    const result = await getOrSet(
      `search:${q.toLowerCase()}`,
      async () => {
        const raw = await getServices().search.search(q);
        // Map TokenInfo → UI Token DTO (asset_id shape)
        const tokens = raw.tokens.map((t) => ({
          asset_id: t.address,
          asset_address: t.address,
          asset_type: t.symbol,
          asset_collection: t.name,
          asset_image: t.image ?? null,
          supply: t.totalSupply ?? null,
          holders: null,
          price_usd: t.priceUsd ?? null,
          market_cap_usd: t.marketCapUsd ?? null,
        }));
        // Defensive: keep highest mcap first even if a fallback indexer omits order.
        tokens.sort(
          (a, b) => (Number(b.market_cap_usd) || 0) - (Number(a.market_cap_usd) || 0)
        );
        return { pools: raw.pools, tokens };
      },
      30_000
    );
    return Response.json(result, { headers: publicCache(15, 30) });
  } catch (e) {
    console.error("GET /api/search", e);
    return apiError(e);
  }
}

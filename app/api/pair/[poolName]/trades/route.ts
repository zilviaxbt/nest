import { NextRequest } from "next/server";
import { fetchPoolByPoolName } from "@/lib/data/pools";
import { fetchPoolTradesByHash, fetchSwaps } from "@/lib/data/trades";
import { decodePoolNameFromUrl } from "@/lib/utils";
import { tradeListSchema } from "@/lib/types";

function poolNameToAssetIds(poolName: string): { token0Id: string; token1Id: string } | null {
  const parts = poolName.split("/");
  if (parts.length < 3) return null;
  const token0Id = parts[0]!.replace(/\$/g, "/");
  const token1Id = parts[1]!.replace(/\$/g, "/");
  return { token0Id, token1Id };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ poolName: string }> }
) {
  try {
    const { poolName } = await params;
    const decoded = decodePoolNameFromUrl(poolName);
    const pool = await fetchPoolByPoolName(decoded);
    if (!pool) {
      return Response.json({ error: "Pool not found" }, { status: 404 });
    }
    const limit = Math.min(100, Number(request.nextUrl.searchParams.get("limit")) || 30);
    if (pool.pool_hash) {
      try {
        const trades = await fetchPoolTradesByHash(pool.pool_hash, limit);
        const out = tradeListSchema.safeParse(trades);
        return Response.json(out.success ? out.data : []);
      } catch {
        // fallback to vfact filter
      }
    }
    const ids = poolNameToAssetIds(pool.pool_name);
    const all = await fetchSwaps({ limit: 200, order: "block_number.desc,tx_in_block.desc,op_index.asc" });
    const filtered = ids
      ? all.filter(
          (t) =>
            (t.swap_token_0_asset_id === ids.token0Id && t.swap_token_1_asset_id === ids.token1Id) ||
            (t.swap_token_0_asset_id === ids.token1Id && t.swap_token_1_asset_id === ids.token0Id)
        )
      : all;
    const out = tradeListSchema.safeParse(filtered.slice(0, limit));
    return Response.json(out.success ? out.data : []);
  } catch (e) {
    console.error("GET /api/pair/[poolName]/trades", e);
    return Response.json(
      { error: e instanceof Error ? e.message : "Server error" },
      { status: 500 }
    );
  }
}

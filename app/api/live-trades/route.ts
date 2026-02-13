import { fetchPools } from "@/lib/data/pools";
import { fetchPoolTradesByHash } from "@/lib/data/trades";
import type { Trade } from "@/lib/types";
import { tokenDisplayName } from "@/lib/utils";

/**
 * GET /api/live-trades?limit=100
 *
 * Fetches recent trades from the most active pools (by 24h volume)
 * and merges them into a single chronologically sorted feed.
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const limit = Math.min(200, Math.max(1, Number(searchParams.get("limit")) || 100));

    // Step 1: Get all pools and pick the top ones by volume
    const allPools = await fetchPools({ limit: 100 });
    const poolsWithHash = allPools.filter((p) => p.pool_hash);

    // Sort by 24h volume descending so we query the busiest pools first
    poolsWithHash.sort((a, b) => {
      const va = Number(a.volume_24h_usd) || 0;
      const vb = Number(b.volume_24h_usd) || 0;
      return vb - va;
    });

    // Take top N pools (balance between coverage and speed)
    const topPools = poolsWithHash.slice(0, 15);

    if (topPools.length === 0) {
      return Response.json([]);
    }

    // Step 2: Fetch trades from each pool in parallel
    const perPool = Math.ceil(limit / topPools.length) + 5; // slight overfetch
    const results = await Promise.allSettled(
      topPools.map(async (pool) => {
        const trades = await fetchPoolTradesByHash(pool.pool_hash!, Math.min(perPool, 30));
        // Enrich each trade with token names/images from the pool
        return trades.map((t) => ({
          ...t,
          // Fill in token names if missing from the trade itself
          swap_token_0_name: t.swap_token_0_name || pool.token0,
          swap_token_1_name: t.swap_token_1_name || pool.token1,
          swap_token_0_image: t.swap_token_0_image || (pool as Record<string, unknown>).token0_image || null,
          swap_token_1_image: t.swap_token_1_image || (pool as Record<string, unknown>).token1_image || null,
          // Add pool context for the pair column
          _pool_name: pool.pool_name,
          _pool_token0_display: tokenDisplayName(pool.token0),
          _pool_token1_display: tokenDisplayName(pool.token1),
        }));
      })
    );

    // Step 3: Merge successful results, sort by time, and trim
    const allTrades: (Trade & Record<string, unknown>)[] = [];
    for (const r of results) {
      if (r.status === "fulfilled") {
        allTrades.push(...r.value);
      }
    }

    // Sort most recent first
    allTrades.sort((a, b) => {
      const ta = new Date(a.created_at).getTime();
      const tb = new Date(b.created_at).getTime();
      return tb - ta;
    });

    return Response.json(allTrades.slice(0, limit));
  } catch (e) {
    console.error("GET /api/live-trades", e);
    return Response.json(
      { error: e instanceof Error ? e.message : "Server error" },
      { status: 500 }
    );
  }
}

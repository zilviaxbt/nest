import { galascope } from "./galascope";
import { poolSchema, type Pool } from "@/lib/types";

/** Try pool list from website_pool_overview_dispatcher(); fall back to dim_gc_pools. */
export async function fetchPools(params: {
  order?: string;
  limit?: number;
  token0?: string;
  token1?: string;
} = {}): Promise<Pool[]> {
  const limit = params.limit ?? 100;
  const range = `0-${Math.max(0, limit - 1)}`;
  try {
    const raw = await galascope.rpc<unknown[]>("website_pool_overview_dispatcher", {});
    if (!Array.isArray(raw) || raw.length === 0) throw new Error("empty");
    const mapped = raw
      .map((row) => mapOverviewRowToPool(row))
      .filter((p): p is Pool => p !== null);
    if (mapped.length === 0) throw new Error("no mapped pools");
    const pools = mapped.slice(0, limit);

    // Enrich with updated_at from dim_gc_pools (overview MV doesn't include timestamps)
    try {
      const dimRows = await galascope.getTable<Record<string, unknown>>(
        "dim_gc_pools",
        { select: "pool_name,updated_at" },
        `0-${Math.max(0, pools.length + 50)}`
      );
      const tsMap = new Map<string, string>();
      for (const r of dimRows) {
        if (typeof r.pool_name === "string" && r.updated_at) {
          tsMap.set(r.pool_name, String(r.updated_at));
        }
      }
      for (const p of pools) {
        if (!p.updated_at && tsMap.has(p.pool_name)) {
          p.updated_at = tsMap.get(p.pool_name)!;
        }
      }
    } catch {
      // non-critical: Updated column stays empty
    }

    return pools;
  } catch {
    const search: Record<string, string> = {};
    if (params.order) search.order = params.order;
    if (params.token0) search.token0 = `eq.${params.token0}`;
    if (params.token1) search.token1 = `eq.${params.token1}`;
    let raw: unknown[];
    try {
      raw = await galascope.getTable<unknown>("dim_gc_pools", search, range);
    } catch (e) {
      if (params.order) {
        const fallbackSearch: Record<string, string> = {};
        if (params.token0) fallbackSearch.token0 = `eq.${params.token0}`;
        if (params.token1) fallbackSearch.token1 = `eq.${params.token1}`;
        raw = await galascope.getTable<unknown>("dim_gc_pools", fallbackSearch, range);
      } else throw e;
    }
    const out: Pool[] = [];
    for (const item of raw) {
      const r = poolSchema.safeParse(item);
      if (r.success) out.push(r.data);
    }
    return out;
  }
}

function mapOverviewRowToPool(row: unknown): Pool | null {
  const r = row as Record<string, unknown>;
  const pool_name = typeof r.pool_name === "string" ? r.pool_name : null;
  if (!pool_name) return null;
  const token0 = typeof r.token0 === "string" ? r.token0 : "";
  const token1 = typeof r.token1 === "string" ? r.token1 : "";
  const fee = typeof r.fee === "number" ? r.fee : Number(r.fee) || 3000;
  const parsed = poolSchema.safeParse({
    pool_name,
    pool_hash: r.pool_hash ?? null,
    token0: token0 || "—",
    token1: token1 || "—",
    fee,
    sqrt_price: r.sqrt_price ?? null,
    current_tick: r.current_tick ?? null,
    liquidity: r.liquidity ?? null,
    gross_liquidity: r.gross_liquidity ?? null,
    token0_amount: r.token0_amount ?? null,
    token1_amount: r.token1_amount ?? null,
    updated_at: r.updated_at ?? null,
    // Overview metrics from mv_dex_pool_overview
    tvl_usd: r.tvl_usd ?? null,
    volume_24h_usd: r.volume_24h_usd ?? null,
    volume_7d_usd: r.volume_7d_usd ?? null,
    apr_24h: r.apr_24h ?? null,
    price_token1_per_token0: r.price_token1_per_token0 ?? null,
    // Token asset IDs (direct from dispatcher)
    token0_asset_id: r.token0_asset_id ?? null,
    token1_asset_id: r.token1_asset_id ?? null,
    // Token images (from dim_asset join)
    token0_image: r.token0_image ?? r.token0_asset_image ?? null,
    token1_image: r.token1_image ?? r.token1_asset_image ?? null,
  });
  return parsed.success ? parsed.data : null;
}

/** Resolve by pool_name, pool_hash, or pool_wallet.
 *  Uses lookup dispatcher to get pool_hash, then enriches with dim_gc_pools + overview data. */
export async function fetchPoolByPoolName(poolName: string): Promise<Pool | null> {
  let lookupHash: string | null = null;
  let resolvedPoolName = poolName;
  let lookupToken0 = "";
  let lookupToken1 = "";
  let lookupFee = 3000;

  // Step 1: Resolve pool identity via lookup dispatcher
  try {
    const raw = await galascope.rpc<unknown[] | unknown>("website_pool_lookup_dispatcher", {
      pool_hash: poolName,
    });
    const arr = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const row = arr[0] as Record<string, unknown> | undefined;
    if (row) {
      lookupHash = typeof row.pool_hash === "string" ? row.pool_hash : null;
      resolvedPoolName = typeof row.pool_name === "string" ? row.pool_name : poolName;
      lookupToken0 = typeof row.token0 === "string" ? row.token0 : "";
      lookupToken1 = typeof row.token1 === "string" ? row.token1 : "";
      lookupFee = typeof row.fee === "number" ? row.fee : Number(row.fee) || 3000;
    }
  } catch {
    // continue to dim_gc_pools
  }

  // Step 2: Get rich data from dim_gc_pools (reserves, liquidity, etc.)
  let tableData: Record<string, unknown> = {};
  try {
    const raw = await galascope.getOne<unknown>("dim_gc_pools", "pool_name", resolvedPoolName);
    if (raw) tableData = raw as Record<string, unknown>;
  } catch {
    // not critical
  }

  // Step 3: Try to find this pool in the overview for TVL/volume metrics
  let overviewData: Record<string, unknown> = {};
  if (lookupHash) {
    try {
      const overview = await galascope.rpc<unknown[]>("website_pool_overview_dispatcher", {});
      if (Array.isArray(overview)) {
        const match = overview.find(
          (r) => (r as Record<string, unknown>).pool_hash === lookupHash
        );
        if (match) overviewData = match as Record<string, unknown>;
      }
    } catch {
      // not critical
    }
  }

  // Step 4: Merge all sources (overview > table > lookup)
  const merged = {
    pool_name: resolvedPoolName,
    pool_hash: lookupHash ?? (tableData.pool_hash as string) ?? null,
    token0: (overviewData.token0 as string) ?? (tableData.token0 as string) ?? lookupToken0 ?? "—",
    token1: (overviewData.token1 as string) ?? (tableData.token1 as string) ?? lookupToken1 ?? "—",
    fee: lookupFee,
    sqrt_price: tableData.sqrt_price ?? null,
    current_tick: tableData.current_tick ?? null,
    liquidity: tableData.liquidity ?? null,
    gross_liquidity: tableData.gross_liquidity ?? null,
    token0_amount: overviewData.token0_amount ?? tableData.token0_amount ?? null,
    token1_amount: overviewData.token1_amount ?? tableData.token1_amount ?? null,
    updated_at: tableData.updated_at ?? null,
    tvl_usd: overviewData.tvl_usd ?? null,
    volume_24h_usd: overviewData.volume_24h_usd ?? null,
    volume_7d_usd: overviewData.volume_7d_usd ?? null,
    apr_24h: overviewData.apr_24h ?? null,
    price_token1_per_token0: overviewData.price_token1_per_token0 ?? null,
    token0_asset_id: overviewData.token0_asset_id ?? null,
    token1_asset_id: overviewData.token1_asset_id ?? null,
  };

  const parsed = poolSchema.safeParse(merged);
  if (parsed.success) return parsed.data;

  // Final fallback: parse table data directly
  if (Object.keys(tableData).length > 0) {
    const fallback = poolSchema.safeParse(tableData);
    if (fallback.success) return fallback.data;
  }

  return null;
}

/** Fallback: find a pool by token0/token1 path (e.g. from pool_name "A/B/fee" -> token0=A, token1=B). */
export async function fetchPoolByTokenPath(token0: string, token1: string): Promise<Pool | null> {
  const pools = await fetchPools({ token0, token1, limit: 10 });
  return pools.length > 0 ? pools[0] : null;
}

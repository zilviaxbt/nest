import { notFound } from "next/navigation";
import { getServices } from "@/blockchain";
import { encodePoolNameForUrl } from "@/lib/utils";
import type { Pool } from "@/lib/types";
import { TokenDetailClient } from "./TokenDetailClient";

type Props = { params: Promise<{ tokenAddress: string }> };

function poolTvl(pool: Pool): number {
  const raw = pool.tvl_usd;
  if (raw == null) return 0;
  const n = typeof raw === "string" ? parseFloat(raw) : raw;
  return Number.isFinite(n) ? n : 0;
}

function tokenMatchesPool(assetId: string, pool: Pool): boolean {
  const id = assetId.toLowerCase();
  return (
    pool.token0_asset_id?.toLowerCase() === id ||
    pool.token1_asset_id?.toLowerCase() === id ||
    pool.token0.toLowerCase() === id ||
    pool.token1.toLowerCase() === id
  );
}

export default async function TokenPage({ params }: Props) {
  const { tokenAddress } = await params;
  const assetId = decodeURIComponent(tokenAddress).trim();
  const assetLower = assetId.toLowerCase();
  // Invalid / truncated addresses used to soft-fail into "No pairs found".
  if (!/^0x[a-f0-9]{40}$/.test(assetLower)) notFound();

  const { tokens, pools } = getServices();

  // One Nest /tokens/:addr call returns metadata + ranked pairList. The old
  // path fired 4 parallel pool fetches and timed out under indexer load.
  const [tokenInfo, pairsForToken] = await Promise.all([
    tokens.getToken(assetId),
    pools.fetchPools({ limit: 100, token0: assetId, order: "liquidity" }),
  ]);
  if (!tokenInfo) notFound();

  const pairMap = new Map<string, Pool>();
  for (const pool of pairsForToken) {
    if (tokenMatchesPool(assetLower, pool) || tokenMatchesPool(tokenInfo.address, pool)) {
      pairMap.set(pool.pool_name, pool);
    }
  }

  const sortedPairs = [...pairMap.values()].sort((a, b) => poolTvl(b) - poolTvl(a));
  const primaryPool = sortedPairs[0] ?? null;
  const primaryPoolAddress = primaryPool
    ? encodePoolNameForUrl(primaryPool.pool_name)
    : null;

  const token = {
    asset_id: tokenInfo.address || assetId,
    asset_address: tokenInfo.address,
    asset_type: tokenInfo.symbol,
    asset_collection: tokenInfo.name,
    asset_image: tokenInfo.image ?? null,
    supply: tokenInfo.totalSupply ?? null,
    decimals: tokenInfo.decimals ?? 18,
    holders: null as number | null,
  };

  return (
    <TokenDetailClient
      token={token}
      pairs={sortedPairs}
      primaryPool={primaryPool}
      primaryPoolAddress={primaryPoolAddress}
    />
  );
}

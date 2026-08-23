/**
 * Pool → FanPair mapping — extracted from TrendingClient (2026-08-23) so the
 * MyNest fan widget and /trending build cards from ONE implementation.
 * DOM-free; images/priceChanges arrive as the caller's cache records.
 */

import type { Pool } from "@/lib/types";
import type { FanPair } from "@/components/home/HotPairsFan";
import type { TokenImgInfo } from "@/lib/token-image-cache";
import { EM_DASH, formatUsdCompact, toFiniteNumber } from "@/lib/format";
import { shouldReversePair } from "@/lib/pair-reverse";
import { encodePoolNameForUrl } from "@/lib/utils";

export function segmentToAssetId(segment: string): string {
  return segment.replace(/\$/g, "/");
}

const FILLER = new Set(["unit", "none", "null", ""]);

/**
 * Extract the short ticker from a token string.
 * e.g. "Token$Unit$NEST$none$none" → "NEST"
 *      "ETH$Unit$none$none" → "ETH"
 * Prefers the type (3rd segment) when it's a real value, otherwise falls
 * back to the first segment (collection).
 */
export function tokenTicker(raw: string): string {
  const sep = raw.includes("$") ? "$" : raw.includes("/") ? "/" : null;
  if (!sep) return raw || EM_DASH;
  const parts = raw.split(sep).map((p) => p.trim()).filter(Boolean);
  const third = parts[2];
  if (third && !FILLER.has(third.toLowerCase()) && /^[a-zA-Z0-9]+$/.test(third)) {
    return third;
  }
  return parts[0] || raw || EM_DASH;
}

/** Raw side tickers of a pool, in stored (token0, token1) order. */
export function poolTickers(pool: Pool): [string, string] {
  const tokenSegments = pool.pool_name
    .split("/")
    .filter((s) => s.includes("$"));
  const sym0 = tokenSegments[0] ? tokenTicker(tokenSegments[0]) : tokenTicker(pool.token0);
  const sym1 = tokenSegments[1] ? tokenTicker(tokenSegments[1]) : tokenTicker(pool.token1);
  return [sym0, sym1];
}

/**
 * Pick the display (non-quote) side of a pool. shouldReversePair knows the
 * chain's quote set, so the fan shows the actual token with the
 * image/price/change data that belongs to it (WETH is token0 of most pools
 * here — always taking token0 put WETH's face on every quote-first pool).
 */
export function pickDisplaySide(p: Pool): {
  assetId: string | null;
  image: string | null;
  tokenRaw: string;
  baseSym: string;
  quoteSym: string;
} {
  const [sym0, sym1] = poolTickers(p);
  if (shouldReversePair(sym0, sym1)) {
    return {
      assetId: p.token1_asset_id ?? segmentToAssetId(p.token1),
      image: p.token1_image ?? null,
      tokenRaw: p.token1,
      baseSym: sym1,
      quoteSym: sym0,
    };
  }
  return {
    assetId: p.token0_asset_id ?? segmentToAssetId(p.token0),
    image: p.token0_image ?? null,
    tokenRaw: p.token0,
    baseSym: sym0,
    quoteSym: sym1,
  };
}

/** Map a pool row to a fan card (stat-card layout: chart + Mcap/Liq/Vol/Hodl). */
export function poolToFanPair(
  p: Pool,
  images: Record<string, TokenImgInfo>,
  priceChanges: Record<string, number | null | undefined>,
): FanPair {
  const side = pickDisplaySide(p);
  const assetId = side.assetId;
  const ext = p as Pool & { market_cap_usd?: number | null; fdv_usd?: number | null };
  return {
    key: p.pool_name,
    href: `/pair/${encodePoolNameForUrl(p.pool_name)}`,
    symbol: side.baseSym.replace(/^\$/, ""),
    quote: side.quoteSym,
    image: side.image || (assetId ? (images[assetId]?.image ?? null) : null),
    volume24h: toFiniteNumber(p.volume_24h_usd) ?? 0,
    change24h: assetId ? (priceChanges[assetId] ?? null) : null,
    priceUsd: assetId ? (images[assetId]?.price_usd ?? null) : null,
    marketCap: toFiniteNumber(ext.market_cap_usd) ?? toFiniteNumber(ext.fdv_usd),
    liquidity: toFiniteNumber(p.tvl_usd),
    assetId,
    sparkPoolId: p.pool_hash ?? null,
  };
}

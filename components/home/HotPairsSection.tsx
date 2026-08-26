"use client";

import { useMemo } from "react";
import Link from "next/link";
import { encodePoolNameForUrl, tokenDisplayName } from "@/lib/utils";
import { toFiniteNumber } from "@/lib/format";
import { shouldReversePair } from "@/lib/pair-reverse";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { FAN_CARD_COUNT, HotPairsFan, type FanPair } from "./HotPairsFan";
import { useTokenImages } from "@/lib/token-image-cache";
import type { Pool } from "@/lib/types";

function poolToHotPair(
  pool: Pool,
  images: Record<string, { image?: string | null }>
): FanPair {
  const raw0 = tokenDisplayName(pool.token0);
  const raw1 = tokenDisplayName(pool.token1);
  const reversed = shouldReversePair(raw0, raw1);
  const symbol = reversed ? raw1 : raw0;
  const quote = reversed ? raw0 : raw1;
  const id0 = pool.token0_asset_id;
  const id1 = pool.token1_asset_id;
  const baseId = reversed ? id1 : id0;
  const img =
    (reversed ? pool.token1_image : pool.token0_image) ??
    (baseId ? images[baseId]?.image ?? null : null) ??
    null;
  const ext = pool as Pool & {
    price_usd?: number | null;
    price_change_24h?: number | null;
    market_cap_usd?: number | null;
    fdv_usd?: number | null;
  };

  return {
    key: pool.pool_hash || pool.pool_name,
    href: `/pair/${encodePoolNameForUrl(pool.pool_name)}`,
    symbol,
    quote,
    image: img,
    volume24h: toFiniteNumber(pool.volume_24h_usd) ?? 0,
    change24h:
      ext.price_change_24h != null && Number.isFinite(Number(ext.price_change_24h))
        ? Number(ext.price_change_24h)
        : null,
    priceUsd: ext.price_usd != null ? Number(ext.price_usd) : null,
    marketCap: toFiniteNumber(ext.market_cap_usd) ?? toFiniteNumber(ext.fdv_usd),
    liquidity: toFiniteNumber(pool.tvl_usd),
    assetId: baseId ?? null,
    sparkPoolId: pool.pool_hash ?? null,
  };
}

/**
 * Top-volume unique-base pools as fan cards, with missing logos enriched —
 * the section's data half, exported for the MyNest fan widget.
 */
export function useHottestFanPairs(): { pairs: FanPair[]; loading: boolean } {
  const { pools, loading } = usePoolsData(100);

  // Pick top-volume unique bases first, then enrich only missing logos for those rows.
  const hottestPools = useMemo(() => {
    const byBase = new Map<string, Pool>();
    const sorted = [...pools].sort(
      (a, b) =>
        (toFiniteNumber(b.volume_24h_usd) ?? 0) - (toFiniteNumber(a.volume_24h_usd) ?? 0)
    );
    for (const p of sorted) {
      const raw0 = tokenDisplayName(p.token0);
      const raw1 = tokenDisplayName(p.token1);
      const reversed = shouldReversePair(raw0, raw1);
      const baseId = (reversed ? p.token1_asset_id : p.token0_asset_id)?.toLowerCase();
      const key = baseId || p.pool_name.toLowerCase();
      if (!byBase.has(key)) byBase.set(key, p);
      // One shared count for every fan (owner ruling): the ring is FAN_CARD_COUNT.
      if (byBase.size >= FAN_CARD_COUNT) break;
    }
    return [...byBase.values()];
  }, [pools]);

  const missingImageIds = useMemo(() => {
    const ids = new Set<string>();
    for (const p of hottestPools) {
      const raw0 = tokenDisplayName(p.token0);
      const raw1 = tokenDisplayName(p.token1);
      const reversed = shouldReversePair(raw0, raw1);
      const baseId = reversed ? p.token1_asset_id : p.token0_asset_id;
      const baseImg = reversed ? p.token1_image : p.token0_image;
      if (baseId && !baseImg) ids.add(baseId);
    }
    return [...ids];
  }, [hottestPools]);
  const images = useTokenImages(missingImageIds);

  const pairs = useMemo(
    () => hottestPools.map((p) => poolToHotPair(p, images)),
    [hottestPools, images]
  );

  return { pairs, loading };
}

export function HotPairsSection({
  hideHeader = false,
  fitHeight = false,
}: { hideHeader?: boolean; fitHeight?: boolean } = {}) {
  const { pairs: hottest, loading } = useHottestFanPairs();

  if (loading) {
    return (
      <section className="min-w-0 w-full overflow-hidden">
        {!hideHeader && (
          <div className="mb-2 flex items-center gap-3">
            <h2 className="terminal-title">Hottest Pairs</h2>
          </div>
        )}
        <div className="flex gap-2 overflow-hidden">
          {Array.from({ length: 8 }).map((_, i) => (
            <div
              key={i}
              className="skeleton flex-shrink-0 w-[120px] aspect-[3/4] rounded-xl"
            />
          ))}
        </div>
      </section>
    );
  }

  if (hottest.length === 0) return null;

  return (
    <section className={`min-w-0 w-full overflow-hidden ${fitHeight ? "h-full" : ""}`}>
      {!hideHeader && (
        <div className="mb-2 flex items-center gap-3">
          <h2 className="terminal-title">Hottest Pairs</h2>
          <span className="font-mono text-[10px] text-muted-foreground/60">top vol 24h</span>
          <Link
            href="/#live-dex-pairs"
            className="terminal-title ml-auto rounded transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            onClick={(e) => {
              e.preventDefault();
              const el = document.getElementById("live-dex-pairs");
              if (el) {
                el.scrollIntoView({ behavior: "smooth" });
                return;
              }
              window.location.href = "/#live-dex-pairs";
            }}
          >
            View all →
          </Link>
        </div>
      )}
      {/* The fanned-hand carousel at every size — it adapts its geometry to
          the stage (compact cards below tablet width; in fitHeight mode it
          also scales into the widget's box). Owner call: the fan IS the
          hottest-pairs presentation, mobile included. */}
      <HotPairsFan pairs={hottest} fitHeight={fitHeight} />
    </section>
  );
}

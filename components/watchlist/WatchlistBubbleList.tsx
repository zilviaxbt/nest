"use client";

import Image from "next/image";
import Link from "next/link";
import { useMemo, useState, type ReactNode } from "react";
import {
  formatUsdCompact,
  formatUsdPriceShort,
  toFiniteNumber,
  tokenAvatarHue,
  tokenAvatarLetter,
} from "@/lib/format";
import { deltaCell } from "@/lib/market-format";
import { useFavorites } from "@/lib/hooks/useFavorites";
import { shouldReversePair } from "@/lib/pair-reverse";
import type { PoolSortBy } from "@/lib/sort-pools";
import { useTokenImages } from "@/lib/token-image-cache";
import type { Pool } from "@/lib/types";
import { encodePoolNameForUrl, tokenDisplayName } from "@/lib/utils";

const SORT_OPTIONS: { key: PoolSortBy; label: string }[] = [
  { key: "mcap", label: "Mkt Cap" },
  { key: "tvl", label: "TVL" },
  { key: "volume", label: "Vol 24h" },
  { key: "apr", label: "APR" },
  { key: "reserves", label: "Reserves" },
  { key: "recent", label: "Recent" },
];

function poolNameToAssetIds(poolName: string): [string, string] | null {
  const parts = poolName.split("/");
  if (parts.length < 3) return null;
  return [parts[0].replace(/\$/g, "/"), parts[1].replace(/\$/g, "/")];
}

function TokenIcon({
  symbol,
  imageUrl,
  size = 28,
}: {
  symbol: string;
  imageUrl?: string | null;
  size?: number;
}) {
  const [imgError, setImgError] = useState(false);
  const letter = tokenAvatarLetter(symbol);
  const hue = tokenAvatarHue(symbol);

  if (imageUrl && !imgError) {
    return (
      <Image
        src={imageUrl}
        alt={symbol}
        width={size}
        height={size}
        className="rounded-full object-cover shrink-0 ring-2 ring-card"
        style={{ width: size, height: size }}
        onError={() => setImgError(true)}
        unoptimized
      />
    );
  }

  return (
    <span
      className="inline-flex items-center justify-center rounded-full font-bold shrink-0 ring-2 ring-card"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.38,
        backgroundColor: `hsl(${hue} 35% 22%)`,
        color: `hsl(${hue} 50% 75%)`,
      }}
    >
      {letter}
    </span>
  );
}

function StarButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      }}
      title={active ? "Remove from favorites" : "Add to favorites"}
      aria-label={active ? "Remove from favorites" : "Add to favorites"}
      className="inline-flex h-8 w-8 items-center justify-center rounded-full text-gold transition-colors duration-150 hover:bg-gold/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <svg
        className="h-4 w-4"
        viewBox="0 0 24 24"
        fill={active ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
      </svg>
    </button>
  );
}

export function WatchlistSortPills({
  sortBy,
  onSortChange,
}: {
  sortBy: PoolSortBy;
  onSortChange: (key: PoolSortBy) => void;
}) {
  /* Control-level segmented control (docs/AURORA.md → Component grammar →
     TABS): bordered container, h-7 segments, active = bg-secondary. */
  return (
    <div
      role="group"
      aria-label="Sort watchlist"
      className="inline-flex flex-wrap items-center rounded border border-border p-0.5"
    >
      {SORT_OPTIONS.map(({ key, label }) => {
        const active = sortBy === key;
        return (
          <button
            key={key}
            type="button"
            aria-pressed={active}
            onClick={() => onSortChange(key)}
            className={`h-7 rounded px-3 text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
              active
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

export function WatchlistBubbleList({
  pools,
  compact = false,
  loading = false,
  emptyHint,
}: {
  pools: Pool[];
  compact?: boolean;
  loading?: boolean;
  emptyHint?: ReactNode;
}) {
  const { favorites, toggleFavorite } = useFavorites();
  const assetIds = useMemo(() => {
    const ids: string[] = [];
    for (const pool of pools) {
      const id0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
      const id1 = pool.token1_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[1];
      if (id0) ids.push(id0);
      if (id1) ids.push(id1);
    }
    return ids;
  }, [pools]);
  const tokenInfo = useTokenImages(assetIds);

  if (loading) {
    /* Geometry-matched .skeleton blocks — the single sanctioned two-step
       opacity breathe; no shimmer, no pulse (docs/AURORA.md → SKELETONS). */
    return (
      <div className="space-y-2">
        {Array.from({ length: compact ? 3 : 5 }).map((_, i) => (
          <div key={i} className="skeleton h-[68px] rounded-lg" />
        ))}
      </div>
    );
  }

  if (pools.length === 0) {
    return (
      <div className="rounded-lg border border-border/40 bg-muted/20 px-5 py-8 text-center text-[13px] text-muted-foreground">
        {emptyHint ?? "No favorites yet."}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {pools.map((pool, idx) => {
        const poolExt = pool as Pool & {
          market_cap_usd?: number | null;
          price_usd?: number | null;
          price_change_24h?: number | null;
        };
        const rawSymbol0 = tokenDisplayName(pool.token0);
        const rawSymbol1 = tokenDisplayName(pool.token1);
        const reversed = shouldReversePair(rawSymbol0, rawSymbol1);
        const symbol0 = reversed ? rawSymbol1 : rawSymbol0;
        const symbol1 = reversed ? rawSymbol0 : rawSymbol1;
        const rawId0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
        const rawId1 = pool.token1_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[1];
        const id0 = reversed ? rawId1 : rawId0;
        const id1 = reversed ? rawId0 : rawId1;
        const img0 =
          (reversed ? pool.token1_image : pool.token0_image) ??
          (id0 ? tokenInfo[id0]?.image : null) ??
          null;
        const img1 =
          (reversed ? pool.token0_image : pool.token1_image) ??
          (id1 ? tokenInfo[id1]?.image : null) ??
          null;

        const volume24h = toFiniteNumber(pool.volume_24h_usd);
        const tvl = toFiniteNumber(pool.tvl_usd);
        const mcap = toFiniteNumber(poolExt.market_cap_usd);
        const token0PriceUsd = id0 ? tokenInfo[id0]?.price_usd ?? null : null;
        const price = toFiniteNumber(poolExt.price_usd) ?? token0PriceUsd;
        const change24h =
          poolExt.price_change_24h != null && Number.isFinite(Number(poolExt.price_change_24h))
            ? Number(poolExt.price_change_24h)
            : null;
        // THE delta formatter + intensity ladder (lib/market-format) — signed,
        // true minus, em-dash when missing; never a hand-rolled percent.
        const delta = deltaCell(change24h);
        const pairHref = `/pair/${encodePoolNameForUrl(pool.pool_name)}`;
        const favKey = pool.pool_name;
        const iconSize = compact ? 26 : 30;

        return (
          <div
            key={favKey}
            className="flex items-center gap-2.5 rounded-lg border border-border/40 bg-card/60 px-3 py-3 transition-colors duration-150 hover:bg-primary/[0.06] sm:gap-3 sm:px-3.5"
          >
            {!compact ? (
              <span className="num w-5 shrink-0 text-center text-[12px] text-muted-foreground/50">
                {idx + 1}
              </span>
            ) : null}

            <StarButton active={favorites.has(favKey)} onClick={() => toggleFavorite(favKey)} />

            <Link
              href={pairHref}
              className="flex min-w-0 flex-1 items-center gap-2.5 transition-opacity hover:opacity-80"
            >
              <span className="flex shrink-0 -space-x-1.5">
                <TokenIcon symbol={symbol0} imageUrl={img0} size={iconSize} />
                <TokenIcon symbol={symbol1} imageUrl={img1} size={iconSize} />
              </span>
              <div className="min-w-0">
                <div className={`truncate font-semibold ${compact ? "text-[13px]" : "text-[14px]"}`}>
                  {symbol0} / {symbol1}
                </div>
                <div className="num truncate text-[11px] text-muted-foreground">
                  {compact
                    ? `TVL ${formatUsdCompact(tvl)}`
                    : `Vol ${formatUsdCompact(volume24h)} · TVL ${formatUsdCompact(tvl)}${
                        mcap != null ? ` · MCap ${formatUsdCompact(mcap)}` : ""
                      }`}
                </div>
              </div>
            </Link>

            <div className="shrink-0 text-right">
              <div className={`num font-semibold ${compact ? "text-[12px]" : "text-[13px]"}`}>
                {formatUsdPriceShort(price)}
              </div>
              <div className={`num text-[11px] ${delta.className}`}>
                {delta.text}
              </div>
            </div>

            {!compact ? (
              <Link
                href={
                  id0 && /^0x[a-fA-F0-9]{40}$/.test(id0)
                    ? `/swap?tokenOut=${encodeURIComponent(id0)}`
                    : "/swap"
                }
                className="hidden h-8 shrink-0 items-center rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px sm:inline-flex"
              >
                Swap
              </Link>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

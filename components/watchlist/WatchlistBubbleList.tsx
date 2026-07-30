"use client";

import Image from "next/image";
import Link from "next/link";
import { useMemo, useState, type ReactNode } from "react";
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

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}

function poolNameToAssetIds(poolName: string): [string, string] | null {
  const parts = poolName.split("/");
  if (parts.length < 3) return null;
  return [parts[0].replace(/\$/g, "/"), parts[1].replace(/\$/g, "/")];
}

function formatUsd(n: number | null): string {
  if (n == null || n === 0) return "—";
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (n >= 1) return "$" + n.toFixed(2);
  if (n >= 0.0001) return "$" + n.toFixed(4);
  if (n > 0) return "$" + n.toFixed(6);
  return "—";
}

function formatPrice(n: number | null): string {
  if (n == null || n === 0) return "—";
  if (n >= 1000) return "$" + n.toFixed(0);
  if (n >= 1) return "$" + n.toFixed(2);
  if (n >= 0.0001) return "$" + n.toFixed(4);
  if (n > 0) return "$" + n.toFixed(8);
  return "—";
}

function formatPct(n: number | null): string {
  if (n == null) return "—";
  if (Math.abs(n) >= 1000) return (n > 0 ? "+" : "") + n.toFixed(0) + "%";
  return (n > 0 ? "+" : "") + n.toFixed(2) + "%";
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
  const letter = (symbol.slice(0, 1) || "?").toUpperCase();
  const hue = (symbol.charCodeAt(0) * 17) % 360;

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
      className="inline-flex h-8 w-8 items-center justify-center rounded-full text-amber-400 transition-colors hover:bg-amber-500/10"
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
  return (
    <div className="flex flex-wrap items-center gap-1">
      {SORT_OPTIONS.map(({ key, label }) => {
        const active = sortBy === key;
        return (
          <button
            key={key}
            type="button"
            onClick={() => onSortChange(key)}
            className={`rounded-full px-3 py-1.5 text-[11px] font-semibold transition-colors ${
              active
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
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
    return (
      <div className="space-y-2">
        {Array.from({ length: compact ? 3 : 5 }).map((_, i) => (
          <div key={i} className="h-[68px] animate-pulse rounded-[22px] bg-muted/25" />
        ))}
      </div>
    );
  }

  if (pools.length === 0) {
    return (
      <div className="rounded-[22px] border border-border/40 bg-muted/20 px-5 py-8 text-center text-[13px] text-muted-foreground">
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

        const volume24h = toNum(pool.volume_24h_usd);
        const tvl = toNum(pool.tvl_usd);
        const mcap = toNum(poolExt.market_cap_usd);
        const token0PriceUsd = id0 ? tokenInfo[id0]?.price_usd ?? null : null;
        const price = toNum(poolExt.price_usd) ?? token0PriceUsd;
        const change24h =
          poolExt.price_change_24h != null && Number.isFinite(Number(poolExt.price_change_24h))
            ? Number(poolExt.price_change_24h)
            : null;
        const up = change24h == null ? null : change24h >= 0;
        const pairHref = `/pair/${encodePoolNameForUrl(pool.pool_name)}`;
        const favKey = pool.pool_name;
        const iconSize = compact ? 26 : 30;

        return (
          <div
            key={favKey}
            className="flex items-center gap-2.5 rounded-[22px] border border-border/25 bg-muted/30 px-3 py-3 transition-colors hover:bg-muted/45 sm:gap-3 sm:px-3.5"
          >
            {!compact ? (
              <span className="w-5 shrink-0 text-center text-[12px] tabular-nums text-muted-foreground/50">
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
                <div className="truncate text-[11px] text-muted-foreground">
                  {compact
                    ? `TVL ${formatUsd(tvl)}`
                    : `Vol ${formatUsd(volume24h)} · TVL ${formatUsd(tvl)}${
                        mcap != null ? ` · MCap ${formatUsd(mcap)}` : ""
                      }`}
                </div>
              </div>
            </Link>

            <div className="shrink-0 text-right">
              <div className={`font-semibold tabular-nums ${compact ? "text-[12px]" : "text-[13px]"}`}>
                {formatPrice(price)}
              </div>
              <div
                className={`text-[11px] tabular-nums ${
                  up == null ? "text-muted-foreground" : up ? "text-green-500" : "text-red-500"
                }`}
              >
                {formatPct(change24h)}
              </div>
            </div>

            {!compact ? (
              <Link
                href={
                  id0 && /^0x[a-fA-F0-9]{40}$/.test(id0)
                    ? `/swap?tokenOut=${encodeURIComponent(id0)}`
                    : "/swap"
                }
                className="hidden shrink-0 rounded-full bg-foreground px-3 py-1.5 text-[12px] font-semibold text-background transition-opacity hover:opacity-90 sm:inline-flex"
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

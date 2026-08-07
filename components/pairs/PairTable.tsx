"use client";

import { useEffect, useState, useMemo, useRef } from "react";
import Image from "next/image";
import Link from "next/link";
import {
  formatPercentCompact,
  formatUsdCompact,
  formatUsdPriceShort,
  toFiniteNumber,
  tokenAvatarHue,
  tokenAvatarLetter,
} from "@/lib/format";
import { tokenDisplayName, encodePoolNameForUrl } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
import { usePriceChanges } from "@/lib/price-change-cache";
import type { PoolSortBy } from "@/lib/sort-pools";
import type { Pool } from "@/lib/types";
import { isPoolTrending } from "@/lib/trending";
import { shouldReversePair } from "@/lib/pair-reverse";
import { useFavorites } from "@/lib/hooks/useFavorites";
import { useLiveTrades, liveTradeKey } from "@/lib/hooks/useLiveTrades";
import { EXPLORER_BASE } from "@/lib/explorer/links";

const explorerBase =
  EXPLORER_BASE;

/** Extract asset_ids from pool_name */
function poolNameToAssetIds(poolName: string): [string, string] | null {
  const parts = poolName.split("/");
  if (parts.length < 3) return null;
  return [parts[0].replace(/\$/g, "/"), parts[1].replace(/\$/g, "/")];
}

function TokenIcon({
  symbol,
  imageUrl,
  compact = false,
}: {
  symbol: string;
  imageUrl?: string | null;
  compact?: boolean;
}) {
  const [imgError, setImgError] = useState(false);
  const letter = tokenAvatarLetter(symbol);
  const hue = tokenAvatarHue(symbol);
  const box = compact ? "h-4 w-4" : "h-5 w-5";
  const px = compact ? 16 : 20;

  if (imageUrl && !imgError) {
    return (
      <Image
        src={imageUrl}
        alt={symbol}
        width={px}
        height={px}
        className={`${box} flex-shrink-0 rounded-full object-cover`}
        onError={() => setImgError(true)}
        unoptimized
      />
    );
  }

  return (
    <span
      className={`inline-flex ${box} flex-shrink-0 items-center justify-center rounded-full ${
        compact ? "text-[8px]" : "text-[9px]"
      } font-bold`}
      style={{ backgroundColor: `hsl(${hue} 35% 22%)`, color: `hsl(${hue} 50% 75%)` }}
    >
      {letter}
    </span>
  );
}

function shortPoolAddr(addr: string): string {
  if (addr.length < 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

/** Fee in hundredths of a bip → display like 0.3% */
function formatFeeBps(fee: number | null | undefined): string | null {
  if (fee == null || !Number.isFinite(fee) || fee <= 0) return null;
  const pct = fee / 10_000;
  if (pct >= 1) return `${pct.toFixed(0)}%`;
  if (pct >= 0.1) return `${pct.toFixed(1)}%`;
  return `${pct.toFixed(2)}%`;
}

function poolMeta(pool: Pool): {
  version: string | null;
  feeLabel: string | null;
  address: string | null;
  dex: string | null;
} {
  const ext = pool as Pool & {
    pool_version?: string | null;
    labels?: string[] | null;
    dex_id?: string | null;
  };
  const address =
    (pool.pool_hash && /^0x[a-fA-F0-9]{40}$/i.test(pool.pool_hash)
      ? pool.pool_hash
      : null) ||
    (/^0x[a-fA-F0-9]{40}$/i.test(pool.pool_name) ? pool.pool_name : null);

  let version = ext.pool_version ?? null;
  if (!version && Array.isArray(ext.labels)) {
    if (ext.labels.includes("v4")) version = "V4";
    else if (ext.labels.includes("v3")) version = "V3";
    else if (ext.labels.includes("v2")) version = "V2";
  }

  const feeLabel = formatFeeBps(pool.fee);
  const dexRaw = ext.dex_id?.replace(/^robinhood[_-]?/i, "") ?? null;
  const dex = dexRaw
    ? dexRaw.replace(/[_-]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
    : null;

  return { version, feeLabel, address, dex };
}

type PairTableProps = {
  pools: Pool[];
  sortBy: PoolSortBy;
  onSortChange: (by: PoolSortBy) => void;
  /**
   * Denser layout for embedded previews (home widgets): tighter rows, smaller
   * type and icons, and the Pool + TVL columns dropped.
   */
  compact?: boolean;
  /** One row per token — links go to /token, pool column shows pool count. */
  rollupMode?: boolean;
};

function ColHeader({
  label,
  sortKey,
  current,
  onSort,
  compact = false,
}: {
  label: string;
  sortKey: PoolSortBy;
  current: PoolSortBy;
  onSort: (by: PoolSortBy) => void;
  compact?: boolean;
}) {
  const active = current === sortKey;
  return (
    <th className={`px-2 ${compact ? "py-1" : "py-1.5"} text-right font-medium whitespace-nowrap`}>
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={`${compact ? "text-[9px]" : "text-[10px]"} uppercase tracking-wider transition-colors ${
          active ? "text-primary" : "text-muted-foreground hover:text-foreground"
        }`}
      >
        {label}
        {active && <span className="ml-0.5">▾</span>}
      </button>
    </th>
  );
}

/* ─── Launchpad status pill — same vocabulary as the launches pages ─── */
function LaunchpadBadge({ graduated }: { graduated: boolean }) {
  return (
    <span
      className={`shrink-0 rounded-full px-1 py-px text-[9px] font-semibold ${
        graduated ? "bg-green-500/10 text-green-400" : "bg-emerald-500/10 text-emerald-400"
      }`}
      title={
        graduated
          ? "Graduated from the launchpad"
          : "Still bonding on the launchpad"
      }
    >
      {graduated ? "Graduated" : "Live"}
    </span>
  );
}

/* ─── Favorites star ─── */
function StarButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      }}
      className="transition-colors duration-150"
      title={active ? "Remove from favorites" : "Add to favorites"}
      aria-label={active ? "Remove from favorites" : "Add to favorites"}
    >
      {active ? (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="hsl(45 96% 50%)" stroke="hsl(45 96% 50%)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
        </svg>
      ) : (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" className="text-muted-foreground/30 hover:text-primary/60" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
        </svg>
      )}
    </button>
  );
}

export function PairTable({
  pools,
  sortBy,
  onSortChange,
  compact = false,
  rollupMode = false,
}: PairTableProps) {
  const [launchpadStatus, setLaunchpadStatus] = useState<Record<string, string>>({});
  const { favorites, toggleFavorite } = useFavorites();

  // ── Compact density: tighter rows, smaller type, fewer columns ──
  const thPadY = compact ? "py-1" : "py-1.5";
  const tdPadY = compact ? "py-0.5" : "py-1";
  const headText = compact ? "text-[9px]" : "text-[10px]";

  // Only enrich IDs that are missing image/price on the pool payload.
  const missingImageOrPriceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pool of pools) {
      const ext = pool as Pool & { price_usd?: number | null };
      const id0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
      const id1 = pool.token1_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[1];
      if (id0 && (!pool.token0_image || ext.price_usd == null)) ids.add(id0);
      if (id1 && !pool.token1_image) ids.add(id1);
    }
    return Array.from(ids);
  }, [pools]);

  const tokenInfo = useTokenImages(missingImageOrPriceIds);

  // Fetch launchpad graduation status
  useEffect(() => {
    fetch("/api/launchpad-status")
      .then((r) => (r.ok ? r.json() : {}))
      .then((data: Record<string, string>) => setLaunchpadStatus(data))
      .catch(() => {});
  }, []);

  // ── Live trade flash: shared poller (same feed as LatestTradeWidget) ──
  const liveTrades = useLiveTrades();
  // Pools whose flash animation is currently running; entries are removed by
  // the row's onAnimationEnd so the next trade can re-trigger the animation.
  const [flashPools, setFlashPools] = useState<Set<string>>(new Set());
  const knownTradeKeysRef = useRef<Set<string>>(new Set());
  const isFirstTradeLoad = useRef(true);

  useEffect(() => {
    if (liveTrades.length === 0) return;

    if (!isFirstTradeLoad.current) {
      const newPools = new Set<string>();
      for (const t of liveTrades) {
        const key = liveTradeKey(t);
        if (!knownTradeKeysRef.current.has(key) && typeof t._pool_name === "string") {
          newPools.add(t._pool_name);
        }
      }
      if (newPools.size > 0) {
        setFlashPools((prev) => {
          const next = new Set(prev);
          for (const pn of newPools) next.add(pn);
          return next;
        });
      }
    }

    const nextKeys = new Set<string>();
    for (const t of liveTrades) nextKeys.add(liveTradeKey(t));
    knownTradeKeysRef.current = nextKeys;
    isFirstTradeLoad.current = false;
  }, [liveTrades]);

  // Gap-fill %24h only when the pool row lacks price_change_24h.
  const missingPriceChangeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pool of pools) {
      const ext = pool as Pool & { price_change_24h?: number | null };
      if (ext.price_change_24h != null && Number.isFinite(Number(ext.price_change_24h))) {
        continue;
      }
      const s0 = tokenDisplayName(pool.token0);
      const s1 = tokenDisplayName(pool.token1);
      const reversed = shouldReversePair(s0, s1);
      const id0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
      const id1 = pool.token1_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[1];
      const displayBaseId = reversed ? id1 : id0;
      if (displayBaseId) ids.add(displayBaseId);
    }
    return Array.from(ids);
  }, [pools]);

  const priceChanges = usePriceChanges(missingPriceChangeIds);

  return (
    <div className="overflow-x-auto rounded border border-border bg-card">
      <table className={`screener-table w-full ${compact ? "text-[10px]" : "text-[11px]"}`}>
        <thead>
          <tr className="border-b border-border">
            <th className={`w-8 px-2 ${thPadY} text-left ${headText} font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap`}>#</th>
            <th className={`w-8 px-1 ${thPadY} text-center whitespace-nowrap`} title="Favorites — connect wallet to sync across devices (coming soon)">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="hsl(45 96% 50%)" stroke="hsl(45 96% 50%)" className="inline" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
              </svg>
            </th>
            <th className={`px-2 ${thPadY} text-left ${headText} font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap`}>Pair</th>
            {!compact && (
              <th
                className={`px-2 ${thPadY} text-left ${headText} font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap`}
                title={rollupMode ? "Number of WETH pools for this token" : "Liquidity pool contract — distinguishes multiple pools for the same tokens"}
              >
                {rollupMode ? "Pools" : "Pool"}
              </th>
            )}
            <th className={`px-2 ${thPadY} text-right ${headText} font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap`}>Price</th>
            <th className={`px-2 ${thPadY} text-right ${headText} font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap`}>%24H</th>
            <ColHeader label="Vol 24h" sortKey="volume" current={sortBy} onSort={onSortChange} compact={compact} />
            <ColHeader label="Mkt Cap" sortKey="mcap" current={sortBy} onSort={onSortChange} compact={compact} />
            {!compact && (
              <ColHeader label="TVL" sortKey="tvl" current={sortBy} onSort={onSortChange} compact={compact} />
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {pools.map((pool, idx) => {
            const poolExt = pool as Pool & {
              market_cap_usd?: number | null;
              fdv_usd?: number | null;
              price_usd?: number | null;
              price_change_24h?: number | null;
              rollup?: boolean;
              pool_count?: number;
              token_address?: string;
              primary_pool?: string;
            };
            const isRollup = rollupMode || poolExt.rollup === true;
            const rawSymbol0 = tokenDisplayName(pool.token0);
            const rawSymbol1 = tokenDisplayName(pool.token1);
            const volume24h = toFiniteNumber(pool.volume_24h_usd);
            const tvl = toFiniteNumber(pool.tvl_usd);
            const mcap =
              toFiniteNumber(poolExt.market_cap_usd) ??
              toFiniteNumber(poolExt.fdv_usd);
            const meta = poolMeta(pool);

            // Resolve asset IDs
            const rawId0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
            const rawId1 = pool.token1_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[1];

            // Images
            const rawImg0 = pool.token0_image ?? (rawId0 ? tokenInfo[rawId0]?.image : null) ?? null;
            const rawImg1 = pool.token1_image ?? (rawId1 ? tokenInfo[rawId1]?.image : null) ?? null;

            // ── Pair reversal: put quote (WETH/stable) second when needed ──
            const reversed = shouldReversePair(rawSymbol0, rawSymbol1);
            const symbol0 = reversed ? rawSymbol1 : rawSymbol0;
            const symbol1 = reversed ? rawSymbol0 : rawSymbol1;
            const img0 = reversed ? rawImg1 : rawImg0;
            const img1 = reversed ? rawImg0 : rawImg1;
            const id0 = reversed ? rawId1 : rawId0;
            const id1 = reversed ? rawId0 : rawId1;

            const tokenAddress = poolExt.token_address ?? id0 ?? pool.pool_name;
            const pairHref = isRollup
              ? `/token/${encodeURIComponent(tokenAddress)}`
              : `/pair/${encodePoolNameForUrl(pool.pool_name)}`;
            const favKey = isRollup ? tokenAddress : pool.pool_name;
            const rowKey = isRollup ? tokenAddress : pool.pool_name;

            // Price: prefer DexScreener USD price, then token image cache / derived
            const token0PriceUsd = id0 ? tokenInfo[id0]?.price_usd ?? null : null;
            const token1PriceUsd = id1 ? tokenInfo[id1]?.price_usd ?? null : null;
            const priceFromOverview = toFiniteNumber(pool.price_token1_per_token0);
            const price =
              toFiniteNumber(poolExt.price_usd) ??
              token0PriceUsd ??
              (reversed && priceFromOverview != null && priceFromOverview > 0 && token1PriceUsd != null
                ? (1 / priceFromOverview) * token1PriceUsd
                : (!reversed && priceFromOverview != null && token1PriceUsd != null
                  ? priceFromOverview * token1PriceUsd
                  : null));

            // 24h price change — prefer pool field (same Nest source); API fills gaps only.
            const change24h =
              poolExt.price_change_24h != null && Number.isFinite(Number(poolExt.price_change_24h))
                ? Number(poolExt.price_change_24h)
                : id0
                  ? priceChanges[id0] ?? priceChanges[id0.toLowerCase()] ?? null
                  : null;

            // Launchpad graduation status from /api/launchpad-status. Only the two
            // states the launchpad actually reports get a badge — anything else
            // (including a token that never launched there) renders nothing.
            const lpStatus0 = id0 ? launchpadStatus[id0] : undefined;
            const lpStatus1 = id1 ? launchpadStatus[id1] : undefined;
            const graduated = lpStatus0 === "Finished" || lpStatus1 === "Finished";
            const onLaunchpad = lpStatus0 === "Ongoing" || lpStatus1 === "Ongoing";

            const flashing = flashPools.has(pool.pool_name);

            return (
              <tr
                // Stable key + class toggle: baking the flash counter into the
                // key remounted the whole row (incl. both token Images) on
                // every live trade just to restart a CSS animation.
                key={rowKey}
                className={`group ${flashing ? "animate-trade-flash" : ""}`}
                onAnimationEnd={
                  flashing
                    ? (e) => {
                        if (e.animationName !== "trade-flash") return;
                        setFlashPools((prev) => {
                          if (!prev.has(pool.pool_name)) return prev;
                          const next = new Set(prev);
                          next.delete(pool.pool_name);
                          return next;
                        });
                      }
                    : undefined
                }
              >
                <td className={`px-2 ${tdPadY} text-muted-foreground/50 tabular-nums whitespace-nowrap`}>{idx + 1}</td>
                <td className={`px-1 ${tdPadY} text-center whitespace-nowrap`}>
                  <StarButton active={favorites.has(favKey)} onClick={() => toggleFavorite(favKey)} />
                </td>
                <td className={`px-2 ${tdPadY} whitespace-nowrap`}>
                  <Link
                    href={pairHref}
                    className="group/pair flex items-center gap-1.5 text-foreground transition-colors"
                  >
                    <span className="flex -space-x-1">
                      <TokenIcon symbol={symbol0} imageUrl={img0} compact={compact} />
                      <TokenIcon symbol={symbol1} imageUrl={img1} compact={compact} />
                    </span>
                    <span className="pair-label transition-colors">{symbol0}</span>
                    <span className="text-muted-foreground/60">/</span>
                    <span className="pair-label transition-colors">{symbol1}</span>
                    {isPoolTrending(pool.pool_name) && (
                      <span className="text-[10px] ml-0.5" title="Trending">🔥</span>
                    )}
                    {(graduated || onLaunchpad) && <LaunchpadBadge graduated={graduated} />}
                  </Link>
                </td>
                {/* Pool identity — per-pool address, or pool count in rollup mode */}
                {!compact && (
                  <td className={`px-2 ${tdPadY} whitespace-nowrap`}>
                    {isRollup ? (
                      <span
                        className="text-[10px] tabular-nums text-muted-foreground"
                        title={`${poolExt.pool_count ?? 1} WETH pool${(poolExt.pool_count ?? 1) !== 1 ? "s" : ""}`}
                      >
                        {(poolExt.pool_count ?? 1) === 1 ? "1 pool" : `${poolExt.pool_count} pools`}
                      </span>
                    ) : meta.address ? (
                      <div className="flex items-center gap-1.5 min-w-0">
                        {meta.version && (
                          <span
                            className="shrink-0 rounded border border-border/80 bg-muted/40 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-muted-foreground"
                            title={meta.dex ? `${meta.dex} ${meta.version}` : meta.version}
                          >
                            {meta.version}
                          </span>
                        )}
                        {meta.feeLabel && meta.version !== "V2" && (
                          <span
                            className="shrink-0 text-[9px] tabular-nums text-muted-foreground/80"
                            title="Pool fee tier"
                          >
                            {meta.feeLabel}
                          </span>
                        )}
                        {explorerBase ? (
                          <a
                            href={`${explorerBase}/address/${encodeURIComponent(meta.address)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="font-mono text-[10px] text-muted-foreground hover:text-primary transition-colors"
                            title={meta.address}
                          >
                            {shortPoolAddr(meta.address)}
                          </a>
                        ) : (
                          <span
                            className="font-mono text-[10px] text-muted-foreground"
                            title={meta.address}
                          >
                            {shortPoolAddr(meta.address)}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="text-muted-foreground/30">—</span>
                    )}
                  </td>
                )}
                {/* Price */}
                <td className={`px-2 ${tdPadY} text-right tabular-nums whitespace-nowrap`}>
                  <span className={price != null ? "text-foreground" : "text-muted-foreground/50"}>
                    {formatUsdPriceShort(price)}
                  </span>
                </td>
                {/* 24H% Change */}
                <td className={`px-2 ${tdPadY} text-right tabular-nums whitespace-nowrap`}>
                  {change24h !== null ? (
                    <span className={change24h > 0 ? "text-green-400" : change24h < 0 ? "text-red-400" : "text-muted-foreground"}>
                      {formatPercentCompact(change24h)}
                    </span>
                  ) : (
                    <span className="text-muted-foreground/30">—</span>
                  )}
                </td>
                {/* Volume 24h */}
                <td className={`px-2 ${tdPadY} text-right tabular-nums whitespace-nowrap`}>
                  <span className={volume24h != null && volume24h > 0 ? "text-foreground" : "text-muted-foreground/50"}>
                    {formatUsdCompact(volume24h)}
                  </span>
                </td>
                {/* Market Cap */}
                <td className={`px-2 ${tdPadY} text-right tabular-nums whitespace-nowrap`}>
                  <span className={mcap != null && mcap > 0 ? "text-foreground" : "text-muted-foreground/50"}>
                    {formatUsdCompact(mcap)}
                  </span>
                </td>
                {/* TVL */}
                {!compact && (
                  <td className={`px-2 ${tdPadY} text-right tabular-nums whitespace-nowrap`}>
                    <span className={tvl != null && tvl > 0 ? "text-foreground" : "text-muted-foreground/50"}>
                      {formatUsdCompact(tvl)}
                    </span>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

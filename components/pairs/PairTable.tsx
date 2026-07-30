"use client";

import { useEffect, useState, useMemo, useRef } from "react";
import Image from "next/image";
import Link from "next/link";
import { tokenDisplayName, encodePoolNameForUrl } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
import { usePriceChanges } from "@/lib/price-change-cache";
import type { PoolSortBy } from "@/lib/sort-pools";
import type { Pool } from "@/lib/types";
import { isPoolTrending } from "@/lib/trending";
import { shouldReversePair } from "@/lib/pair-reverse";
import { useFavorites } from "@/lib/hooks/useFavorites";
import { useLiveTrades, liveTradeKey } from "@/lib/hooks/useLiveTrades";

const explorerBase =
  process.env.NEXT_PUBLIC_EXPLORER_URL?.replace(/\/$/, "") || "";

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}

/** Extract asset_ids from pool_name */
function poolNameToAssetIds(poolName: string): [string, string] | null {
  const parts = poolName.split("/");
  if (parts.length < 3) return null;
  return [parts[0].replace(/\$/g, "/"), parts[1].replace(/\$/g, "/")];
}

function TokenIcon({ symbol, imageUrl }: { symbol: string; imageUrl?: string | null }) {
  const [imgError, setImgError] = useState(false);
  const letter = (symbol.slice(0, 1) || "?").toUpperCase();
  const hue = (symbol.charCodeAt(0) * 17) % 360;

  if (imageUrl && !imgError) {
    return (
      <Image
        src={imageUrl}
        alt={symbol}
        width={20}
        height={20}
        className="h-5 w-5 flex-shrink-0 rounded-full object-cover"
        onError={() => setImgError(true)}
        unoptimized
      />
    );
  }

  return (
    <span
      className="inline-flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full text-[9px] font-bold"
      style={{ backgroundColor: `hsl(${hue} 35% 22%)`, color: `hsl(${hue} 50% 75%)` }}
    >
      {letter}
    </span>
  );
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
  if (n >= 1000) return (n > 0 ? "+" : "") + n.toFixed(0) + "%";
  return (n > 0 ? "+" : "") + n.toFixed(2) + "%";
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
  compact?: boolean;
  /** One row per token — links go to /token, pool column shows pool count. */
  rollupMode?: boolean;
};

function ColHeader({
  label,
  sortKey,
  current,
  onSort,
}: {
  label: string;
  sortKey: PoolSortBy;
  current: PoolSortBy;
  onSort: (by: PoolSortBy) => void;
}) {
  const active = current === sortKey;
  return (
    <th className="px-2 py-1.5 text-right font-medium whitespace-nowrap">
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={`text-[10px] uppercase tracking-wider transition-colors ${
          active ? "text-primary" : "text-muted-foreground hover:text-foreground"
        }`}
      >
        {label}
        {active && <span className="ml-0.5">▾</span>}
      </button>
    </th>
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

export function PairTable({ pools, sortBy, onSortChange, compact, rollupMode = false }: PairTableProps) {
  const [launchpadStatus, setLaunchpadStatus] = useState<Record<string, string>>({});
  const { favorites, toggleFavorite } = useFavorites();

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
  const [flashCounters, setFlashCounters] = useState<Record<string, number>>({});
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
        setFlashCounters((prev) => {
          const next = { ...prev };
          for (const pn of newPools) {
            next[pn] = (next[pn] || 0) + 1;
          }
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
      <table className="screener-table w-full text-[11px]">
        <thead>
          <tr className="border-b border-border">
            <th className="w-8 px-2 py-1.5 text-left text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">#</th>
            <th className="w-8 px-1 py-1.5 text-center whitespace-nowrap" title="Favorites — connect wallet to sync across devices (coming soon)">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="hsl(45 96% 50%)" stroke="hsl(45 96% 50%)" className="inline" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
              </svg>
            </th>
            <th className="px-2 py-1.5 text-left text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Pair</th>
            <th
              className="px-2 py-1.5 text-left text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap"
              title={rollupMode ? "Number of WETH pools for this token" : "Liquidity pool contract — distinguishes multiple pools for the same tokens"}
            >
              {rollupMode ? "Pools" : "Pool"}
            </th>
            <th className="px-2 py-1.5 text-right text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Price</th>
            <th className="px-2 py-1.5 text-right text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">%24H</th>
            <ColHeader label="Vol 24h" sortKey="volume" current={sortBy} onSort={onSortChange} />
            <ColHeader label="Mkt Cap" sortKey="mcap" current={sortBy} onSort={onSortChange} />
            <ColHeader label="TVL" sortKey="tvl" current={sortBy} onSort={onSortChange} />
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
            const volume24h = toNum(pool.volume_24h_usd);
            const tvl = toNum(pool.tvl_usd);
            const mcap =
              toNum(poolExt.market_cap_usd) ??
              toNum(poolExt.fdv_usd);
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
            const priceFromOverview = toNum(pool.price_token1_per_token0);
            const price =
              toNum(poolExt.price_usd) ??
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

            // Launchpad graduation status
            const lpStatus0 = id0 ? launchpadStatus[id0] : undefined;
            const lpStatus1 = id1 ? launchpadStatus[id1] : undefined;
            const isLaunchpad = lpStatus0 !== undefined || lpStatus1 !== undefined;
            const graduated = lpStatus0 === "Finished" || lpStatus1 === "Finished";
            const onLaunchpad = lpStatus0 === "Ongoing" || lpStatus1 === "Ongoing";

            return (
              <tr
                key={`${rowKey}-${flashCounters[pool.pool_name] || 0}`}
                className={`group ${flashCounters[pool.pool_name] ? "animate-trade-flash" : ""}`}
              >
                <td className="px-2 py-1 text-muted-foreground/50 tabular-nums whitespace-nowrap">{idx + 1}</td>
                <td className="px-1 py-1 text-center whitespace-nowrap">
                  <StarButton active={favorites.has(favKey)} onClick={() => toggleFavorite(favKey)} />
                </td>
                <td className="px-2 py-1 whitespace-nowrap">
                  <Link
                    href={pairHref}
                    className="group/pair flex items-center gap-1.5 text-foreground transition-colors"
                  >
                    <span className="flex -space-x-1">
                      <TokenIcon symbol={symbol0} imageUrl={img0} />
                      <TokenIcon symbol={symbol1} imageUrl={img1} />
                    </span>
                    <span className="pair-label transition-colors">{symbol0}</span>
                    <span className="text-muted-foreground/60">/</span>
                    <span className="pair-label transition-colors">{symbol1}</span>
                    {isPoolTrending(pool.pool_name) && (
                      <span className="text-[10px] ml-0.5" title="Trending">🔥</span>
                    )}
                  </Link>
                </td>
                {/* Pool identity — per-pool address, or pool count in rollup mode */}
                <td className="px-2 py-1 whitespace-nowrap">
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
                {/* Price */}
                <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                  <span className={price != null ? "text-foreground" : "text-muted-foreground/50"}>
                    {formatPrice(price)}
                  </span>
                </td>
                {/* 24H% Change */}
                <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                  {change24h !== null ? (
                    <span className={change24h > 0 ? "text-green-400" : change24h < 0 ? "text-red-400" : "text-muted-foreground"}>
                      {formatPct(change24h)}
                    </span>
                  ) : (
                    <span className="text-muted-foreground/30">—</span>
                  )}
                </td>
                {/* Volume 24h */}
                <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                  <span className={volume24h != null && volume24h > 0 ? "text-foreground" : "text-muted-foreground/50"}>
                    {formatUsd(volume24h)}
                  </span>
                </td>
                {/* Market Cap */}
                <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                  <span className={mcap != null && mcap > 0 ? "text-foreground" : "text-muted-foreground/50"}>
                    {formatUsd(mcap)}
                  </span>
                </td>
                {/* TVL */}
                <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                  <span className={tvl != null && tvl > 0 ? "text-foreground" : "text-muted-foreground/50"}>
                    {formatUsd(tvl)}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function formatAge(ts: string | Date): string {
  const d = typeof ts === "string" ? new Date(ts) : ts;
  if (Number.isNaN(d.getTime())) return "—";
  const diffMs = Date.now() - d.getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  return `${months}mo`;
}

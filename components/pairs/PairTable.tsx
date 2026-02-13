"use client";

import { useEffect, useState, useMemo, useRef, useCallback } from "react";
import Image from "next/image";
import Link from "next/link";
import { tokenDisplayName, encodePoolNameForUrl } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
import type { PoolSortBy } from "@/lib/sort-pools";
import type { Pool, Trade } from "@/lib/types";
import { isPoolTrending } from "@/lib/trending";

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

function formatFee(bps: number): string {
  const pct = bps / 10000;
  if (pct >= 1) return pct.toFixed(0) + "%";
  if (pct >= 0.1) return pct.toFixed(1) + "%";
  return pct.toFixed(2) + "%";
}

type PairTableProps = {
  pools: Pool[];
  sortBy: PoolSortBy;
  onSortChange: (by: PoolSortBy) => void;
  compact?: boolean;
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

function useFavorites(): [Set<string>, (poolName: string) => void] {
  const [favorites, setFavorites] = useState<Set<string>>(new Set());

  useEffect(() => {
    try {
      const stored = localStorage.getItem("moonscreener_favorites");
      if (stored) setFavorites(new Set(JSON.parse(stored)));
    } catch {}
  }, []);

  const toggle = (poolName: string) => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(poolName)) next.delete(poolName);
      else next.add(poolName);
      try {
        localStorage.setItem("moonscreener_favorites", JSON.stringify([...next]));
      } catch {}
      return next;
    });
  };

  return [favorites, toggle];
}

export function PairTable({ pools, sortBy, onSortChange, compact }: PairTableProps) {
  const [launchpadStatus, setLaunchpadStatus] = useState<Record<string, string>>({});
  const [priceChanges, setPriceChanges] = useState<Record<string, number>>({});
  const [favorites, toggleFavorite] = useFavorites();

  // Collect unique asset_ids for fetching
  const assetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pool of pools) {
      const id0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
      const id1 = pool.token1_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[1];
      if (id0) ids.add(id0);
      if (id1) ids.add(id1);
    }
    return Array.from(ids);
  }, [pools]);

  // Shared global token image cache
  const tokenInfo = useTokenImages(assetIds);

  // Fetch launchpad graduation status
  useEffect(() => {
    fetch("/api/launchpad-status")
      .then((r) => (r.ok ? r.json() : {}))
      .then((data: Record<string, string>) => setLaunchpadStatus(data))
      .catch(() => {});
  }, []);

  // ── Live trade flash: poll recent trades and flash matching pool rows ──
  // Use a counter per pool so React key changes force animation replay
  const [flashCounters, setFlashCounters] = useState<Record<string, number>>({});
  const knownTradeKeysRef = useRef<Set<string>>(new Set());
  const isFirstTradeLoad = useRef(true);

  const fetchRecentTrades = useCallback(async () => {
    try {
      const res = await fetch("/api/live-trades?limit=50");
      if (!res.ok) return;
      const data: (Trade & Record<string, unknown>)[] = await res.json();
      if (!Array.isArray(data)) return;

      // Build unique key per trade including op_index + pool to handle multi-trade txs
      const makeKey = (t: Trade & Record<string, unknown>) =>
        (t.tx_number ?? "") + "|" + (t.created_at ?? "") + "|" + (t.op_index ?? "") + "|" + (t._pool_name ?? "");

      if (!isFirstTradeLoad.current) {
        const newPools = new Set<string>();
        for (const t of data) {
          const key = makeKey(t);
          if (!knownTradeKeysRef.current.has(key) && typeof t._pool_name === "string") {
            newPools.add(t._pool_name);
          }
        }
        if (newPools.size > 0) {
          // Increment counter for each pool with new trades — this changes
          // the React key on the <tr>, forcing it to remount & replay the animation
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
      for (const t of data) {
        nextKeys.add(makeKey(t));
      }
      knownTradeKeysRef.current = nextKeys;
      isFirstTradeLoad.current = false;
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    fetchRecentTrades();
    const id = setInterval(fetchRecentTrades, 10_000);
    return () => clearInterval(id);
  }, [fetchRecentTrades]);

  // Fetch 24h price changes using token price dispatcher (token0 = base token)
  const token0AssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pool of pools) {
      const id0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
      if (id0) ids.add(id0);
    }
    return Array.from(ids);
  }, [pools]);

  useEffect(() => {
    if (token0AssetIds.length === 0) return;
    const chunks: string[][] = [];
    for (let i = 0; i < token0AssetIds.length; i += 40) {
      chunks.push(token0AssetIds.slice(i, i + 40));
    }
    for (const chunk of chunks) {
      fetch(`/api/price-changes?ids=${chunk.map(encodeURIComponent).join(",")}`)
        .then((r) => (r.ok ? r.json() : {}))
        .then((data: Record<string, number>) => {
          setPriceChanges((prev) => ({ ...prev, ...data }));
        })
        .catch(() => {});
    }
  }, [token0AssetIds]);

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
            <th className="px-2 py-1.5 text-right text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Price</th>
            <th className="px-2 py-1.5 text-right text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">%24H</th>
            <ColHeader label="Vol 24h" sortKey="volume" current={sortBy} onSort={onSortChange} />
            <ColHeader label="Vol 7d" sortKey="volume7d" current={sortBy} onSort={onSortChange} />
            <ColHeader label="Mkt Cap" sortKey="tvl" current={sortBy} onSort={onSortChange} />
            <ColHeader label="TVL" sortKey="reserves" current={sortBy} onSort={onSortChange} />
            <th className="px-2 py-1.5 text-center text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Fee</th>
            <ColHeader label="APR 24h" sortKey="apr" current={sortBy} onSort={onSortChange} />
            <th className="px-2 py-1.5 text-center text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Graduated</th>
            {!compact && (
              <ColHeader label="Updated" sortKey="recent" current={sortBy} onSort={onSortChange} />
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {pools.map((pool, idx) => {
            const poolAddress = encodePoolNameForUrl(pool.pool_name);
            const symbol0 = tokenDisplayName(pool.token0);
            const symbol1 = tokenDisplayName(pool.token1);
            const volume24h = toNum(pool.volume_24h_usd);
            const volume7d = toNum(pool.volume_7d_usd);
            const tvl = toNum(pool.tvl_usd);
            const apr = toNum(pool.apr_24h);
            const r0 = toNum(pool.token0_amount);
            const r1 = toNum(pool.token1_amount);
            const age = pool.updated_at ? formatAge(pool.updated_at) : "—";

            // Resolve asset IDs
            const id0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
            const id1 = pool.token1_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[1];

            // Images
            const img0 = pool.token0_image ?? (id0 ? tokenInfo[id0]?.image : null) ?? null;
            const img1 = pool.token1_image ?? (id1 ? tokenInfo[id1]?.image : null) ?? null;

            // Price (token0 USD price)
            const priceFromOverview = toNum(pool.price_token1_per_token0);
            const token1PriceUsd = id1 ? tokenInfo[id1]?.price_usd ?? null : null;
            const token0PriceUsd = id0 ? tokenInfo[id0]?.price_usd ?? null : null;
            const price = token0PriceUsd
              ?? (priceFromOverview != null && token1PriceUsd != null ? priceFromOverview * token1PriceUsd : null);

            // Market cap estimate: price * token0 reserve amount
            const mcap = price != null && r0 != null && r0 > 0 ? price * r0 : null;

            // 24h price change (keyed by token0 asset_id)
            const change24h = id0 ? priceChanges[id0] ?? null : null;

            // Launchpad graduation status
            const lpStatus0 = id0 ? launchpadStatus[id0] : undefined;
            const lpStatus1 = id1 ? launchpadStatus[id1] : undefined;
            const isLaunchpad = lpStatus0 !== undefined || lpStatus1 !== undefined;
            const graduated = lpStatus0 === "Finished" || lpStatus1 === "Finished";
            const onLaunchpad = lpStatus0 === "Ongoing" || lpStatus1 === "Ongoing";

            return (
              <tr
                key={`${pool.pool_name}-${flashCounters[pool.pool_name] || 0}`}
                className={`group ${flashCounters[pool.pool_name] ? "animate-trade-flash" : ""}`}
              >
                <td className="px-2 py-1 text-muted-foreground/50 tabular-nums whitespace-nowrap">{idx + 1}</td>
                <td className="px-1 py-1 text-center whitespace-nowrap">
                  <StarButton active={favorites.has(pool.pool_name)} onClick={() => toggleFavorite(pool.pool_name)} />
                </td>
                <td className="px-2 py-1 whitespace-nowrap">
                  <Link
                    href={`/pair/${poolAddress}`}
                    className="group/pair flex items-center gap-1.5 text-foreground transition-colors"
                  >
                    <span className="flex -space-x-1">
                      <TokenIcon symbol={symbol0} imageUrl={img0} />
                      <TokenIcon symbol={symbol1} imageUrl={img1} />
                    </span>
                    <span className="group-hover/pair:text-primary transition-colors">{symbol0}</span>
                    <span className="text-muted-foreground/60">/</span>
                    <span className="group-hover/pair:text-primary transition-colors">{symbol1}</span>
                    {isPoolTrending(pool.pool_name) && (
                      <span className="text-[10px] ml-0.5" title="Trending">🔥</span>
                    )}
                  </Link>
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
                {/* Volume 7d */}
                <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                  <span className={volume7d != null && volume7d > 0 ? "text-foreground" : "text-muted-foreground/50"}>
                    {formatUsd(volume7d)}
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
                {/* Fee Tier */}
                <td className="px-2 py-1 text-center tabular-nums text-muted-foreground/70 text-[10px] whitespace-nowrap">
                  {formatFee(pool.fee)}
                </td>
                {/* APR 24h */}
                <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                  {apr != null && apr > 0 ? (
                    <span className="text-green-400">{apr.toFixed(1)}%</span>
                  ) : (
                    <span className="text-muted-foreground/50">—</span>
                  )}
                </td>
                {/* Graduated */}
                <td className="px-2 py-1 text-center whitespace-nowrap">
                  {graduated ? (
                    <span className="text-green-400" title="Graduated from Launchpad">✓</span>
                  ) : onLaunchpad ? (
                    <span className="text-yellow-400" title="Active on Launchpad">●</span>
                  ) : isLaunchpad ? (
                    <span className="text-muted-foreground/50">—</span>
                  ) : null}
                </td>
                {!compact && (
                  <td className="px-2 py-1 text-right tabular-nums text-muted-foreground/70 text-[10px] whitespace-nowrap">
                    {age}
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

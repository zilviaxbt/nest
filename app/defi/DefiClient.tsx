"use client";

import { useEffect, useMemo, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { encodePoolNameForUrl } from "@/lib/utils";
import { shouldReversePair } from "@/lib/pair-reverse";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import { formatFeePercent, WETH_ADDRESS } from "@/lib/liquidity/constants";
import { LiquidityModal } from "@/components/defi/LiquidityModal";
import { NewPositionFlow } from "@/components/defi/NewPositionFlow";
import { NestExploreStats } from "@/components/defi/NestExploreStats";
import { Sparkline } from "@/components/defi/Sparkline";
import { useWallet } from "@/lib/wallet/context";
import {
  fetchV3Positions,
  type V3Position,
} from "@/lib/liquidity/actions";
import type { Address } from "viem";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { knownTokenLogo } from "@/lib/known-token-logos";
import { useWalletBalances } from "@/lib/swap/hooks/useWalletBalances";
import { ROBINHOOD_CHAIN_ID } from "@/lib/swap/constants";

type MainTab = "positions" | "pools" | "tokens";
type SortKey = "tvl" | "volume" | "apr" | "change";

type ExploreToken = {
  address: string;
  symbol: string;
  image: string | null;
  tvl: number;
  volume24h: number;
  poolCount: number;
  bestPool: DefiPoolDto;
  /** Best pool for sparkline / pair link */
  sparkPoolId: string;
};

function TokenAvatar({
  symbol,
  address,
  image,
  size = 28,
}: {
  symbol: string;
  address?: string;
  image?: string | null;
  size?: number;
}) {
  const [err, setErr] = useState(false);
  const logo = image || knownTokenLogo(address, symbol);
  const letter = (symbol.slice(0, 1) || "?").toUpperCase();
  const hue = (symbol.charCodeAt(0) * 17) % 360;
  if (logo && !err) {
    return (
      <Image
        src={logo}
        alt={symbol}
        width={size}
        height={size}
        className="rounded-full object-cover shrink-0 ring-2 ring-card"
        style={{ width: size, height: size }}
        onError={() => setErr(true)}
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

function PairIcons({
  pool,
  size = 28,
}: {
  pool: DefiPoolDto;
  size?: number;
}) {
  const reversed = shouldReversePair(pool.token0, pool.token1);
  const a = {
    symbol: reversed ? pool.token1 : pool.token0,
    address: reversed ? pool.token1Address : pool.token0Address,
    image: reversed ? pool.token1Image : pool.token0Image,
  };
  const b = {
    symbol: reversed ? pool.token0 : pool.token1,
    address: reversed ? pool.token0Address : pool.token1Address,
    image: reversed ? pool.token0Image : pool.token1Image,
  };
  return (
    <div className="flex items-center -space-x-2 shrink-0">
      <TokenAvatar {...a} size={size} />
      <TokenAvatar {...b} size={size} />
    </div>
  );
}

function formatUsd(n: number | null | undefined): string {
  if (n == null || n === 0) return "—";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (n >= 0.01) return "$" + n.toFixed(2);
  return "<$0.01";
}

function formatApr(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return "—";
  if (n >= 1000) return n.toFixed(0) + "%";
  if (n >= 10) return n.toFixed(1) + "%";
  return n.toFixed(2) + "%";
}

function formatPct(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(2)}%`;
}

function pairLabel(pool: DefiPoolDto): string {
  const reversed = shouldReversePair(pool.token0, pool.token1);
  const a = reversed ? pool.token1 : pool.token0;
  const b = reversed ? pool.token0 : pool.token1;
  return `${a} / ${b}`;
}

function swapHref(tokenAddress: string): string {
  const isWeth = tokenAddress.toLowerCase() === WETH_ADDRESS.toLowerCase();
  const out = isWeth
    ? "0x0000000000000000000000000000000000000000"
    : tokenAddress;
  const q = new URLSearchParams({
    chainId: String(ROBINHOOD_CHAIN_ID),
    tokenOut: out,
  });
  return `/swap?${q.toString()}`;
}

function poolSwapHref(pool: DefiPoolDto): string {
  const reversed = shouldReversePair(pool.token0, pool.token1);
  const outAddr = reversed ? pool.token0Address : pool.token1Address;
  // Prefer non-WETH as tokenOut so users land on the “interesting” side.
  const weth = WETH_ADDRESS.toLowerCase();
  const a = pool.token0Address.toLowerCase();
  const b = pool.token1Address.toLowerCase();
  const prefer =
    a === weth ? pool.token1Address : b === weth ? pool.token0Address : outAddr;
  return swapHref(prefer);
}

export function DefiClient() {
  const { address, isConnected } = useWallet();
  const { holdings, loading: holdingsLoading } = useWalletBalances(address);
  const [pools, setPools] = useState<DefiPoolDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  /** `undefined` closed · `null` new position · pool object manage */
  const [active, setActive] = useState<DefiPoolDto | null | undefined>(
    undefined
  );
  const [positions, setPositions] = useState<V3Position[]>([]);
  const [walletOpen, setWalletOpen] = useState(false);
  const [tab, setTab] = useState<MainTab>("positions");
  const [sortBy, setSortBy] = useState<SortKey>("volume");
  const [versionFilter, setVersionFilter] = useState<"all" | "v2" | "v3">(
    "all"
  );
  const [priceChanges, setPriceChanges] = useState<Record<string, number>>({});

  const openNewPosition = () => setActive(null);
  const openPool = (pool: DefiPoolDto) => setActive(pool);
  const closeModal = () => setActive(undefined);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/defi-pools");
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data)) setPools(data);
        }
      } catch {
        /* ignore */
      }
      setLoading(false);
    })();
  }, []);

  useEffect(() => {
    if (!address || !isConnected) {
      setPositions([]);
      return;
    }
    fetchV3Positions(address as Address)
      .then(setPositions)
      .catch(() => setPositions([]));
  }, [address, isConnected]);

  // Aggregate tokens from Nest-indexed LP pools
  const exploreTokens = useMemo(() => {
    const map = new Map<string, ExploreToken>();
    const weth = WETH_ADDRESS.toLowerCase();
    for (const p of pools) {
      for (const side of [
        {
          address: p.token0Address,
          symbol: p.token0,
          image: p.token0Image,
        },
        {
          address: p.token1Address,
          symbol: p.token1,
          image: p.token1Image,
        },
      ]) {
        if (!side.address) continue;
        const key = side.address.toLowerCase();
        // Skip wrapped native as a “token row” — ETH is implied via pools
        if (key === weth) continue;
        const halfTvl = (p.tvl || 0) / 2;
        const halfVol = (p.volume24h || 0) / 2;
        const prev = map.get(key);
        if (!prev) {
          map.set(key, {
            address: side.address,
            symbol: side.symbol || "TOKEN",
            image: side.image,
            tvl: halfTvl,
            volume24h: halfVol,
            poolCount: 1,
            bestPool: p,
            sparkPoolId: p.poolHash,
          });
        } else {
          prev.tvl += halfTvl;
          prev.volume24h += halfVol;
          prev.poolCount += 1;
          if ((p.tvl || 0) > (prev.bestPool.tvl || 0)) {
            prev.bestPool = p;
            prev.sparkPoolId = p.poolHash;
            if (side.image) prev.image = side.image;
            if (side.symbol) prev.symbol = side.symbol;
          }
        }
      }
    }
    return [...map.values()];
  }, [pools]);

  // Price changes for token rows + pool base tokens
  useEffect(() => {
    const ids = new Set<string>();
    for (const t of exploreTokens.slice(0, 80)) ids.add(t.address);
    for (const p of pools.slice(0, 40)) {
      ids.add(p.token0Address);
      ids.add(p.token1Address);
    }
    const list = [...ids].filter(Boolean);
    if (list.length === 0) return;
    const controller = new AbortController();
    fetch(`/api/price-changes?ids=${encodeURIComponent(list.join(","))}`, {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : {}))
      .then((data: Record<string, number>) => {
        const next: Record<string, number> = {};
        for (const [k, v] of Object.entries(data ?? {})) {
          if (typeof v === "number" && Number.isFinite(v)) {
            next[k.toLowerCase()] = v;
          }
        }
        setPriceChanges(next);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [exploreTokens, pools]);

  const stats = useMemo(() => {
    let tvl = 0;
    let volume24h = 0;
    let v2Tvl = 0;
    let v3Tvl = 0;
    for (const p of pools) {
      tvl += p.tvl || 0;
      volume24h += p.volume24h || 0;
      if (p.version === "v2") v2Tvl += p.tvl || 0;
      else v3Tvl += p.tvl || 0;
    }
    return { tvl, volume24h, v2Tvl, v3Tvl, poolCount: pools.length };
  }, [pools]);

  const filteredPools = useMemo(() => {
    const q = query.trim().toLowerCase();
    return pools.filter((p) => {
      if (versionFilter !== "all" && p.version !== versionFilter) return false;
      if (!q) return true;
      return `${p.token0} ${p.token1} ${p.poolHash}`
        .toLowerCase()
        .includes(q);
    });
  }, [pools, query, versionFilter]);

  const sortedPools = useMemo(() => {
    const list = [...filteredPools];
    list.sort((a, b) => {
      if (sortBy === "volume") return b.volume24h - a.volume24h;
      if (sortBy === "apr") return b.apr - a.apr;
      if (sortBy === "change") {
        const ca =
          priceChanges[a.token0Address.toLowerCase()] ??
          priceChanges[a.token1Address.toLowerCase()] ??
          0;
        const cb =
          priceChanges[b.token0Address.toLowerCase()] ??
          priceChanges[b.token1Address.toLowerCase()] ??
          0;
        return Math.abs(cb) - Math.abs(ca);
      }
      return b.tvl - a.tvl;
    });
    return list;
  }, [filteredPools, sortBy, priceChanges]);

  const sortedTokens = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = exploreTokens;
    if (q) {
      list = list.filter(
        (t) =>
          t.symbol.toLowerCase().includes(q) ||
          t.address.toLowerCase().includes(q)
      );
    }
    list = [...list];
    list.sort((a, b) => {
      if (sortBy === "tvl") return b.tvl - a.tvl;
      if (sortBy === "apr") return b.bestPool.apr - a.bestPool.apr;
      if (sortBy === "change") {
        const ca = priceChanges[a.address.toLowerCase()] ?? 0;
        const cb = priceChanges[b.address.toLowerCase()] ?? 0;
        return cb - ca;
      }
      return b.volume24h - a.volume24h;
    });
    return list;
  }, [exploreTokens, query, sortBy, priceChanges]);

  const openPositions = positions.filter((p) => p.liquidity > 0n);

  const topPools = useMemo(
    () => [...pools].sort((a, b) => b.tvl - a.tvl).slice(0, 8),
    [pools]
  );

  const poolForPosition = (pos: V3Position): DefiPoolDto | undefined => {
    const a = pos.token0.toLowerCase();
    const b = pos.token1.toLowerCase();
    return pools.find((p) => {
      const t0 = p.token0Address.toLowerCase();
      const t1 = p.token1Address.toLowerCase();
      return (t0 === a && t1 === b) || (t0 === b && t1 === a);
    });
  };

  const changeForPool = (pool: DefiPoolDto): number | null => {
    const weth = WETH_ADDRESS.toLowerCase();
    const a = pool.token0Address.toLowerCase();
    const b = pool.token1Address.toLowerCase();
    const base = a === weth ? b : b === weth ? a : a;
    const v = priceChanges[base];
    return v != null && Number.isFinite(v) ? v : null;
  };

  if (active === null) {
    return (
      <div className="max-w-6xl mx-auto">
        <NewPositionFlow
          pools={pools}
          holdings={holdings}
          holdingsLoading={holdingsLoading}
          onClose={closeModal}
        />
      </div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto">
      <NestExploreStats
        volume24h={stats.volume24h}
        tvl={stats.tvl}
        v2Tvl={stats.v2Tvl}
        v3Tvl={stats.v3Tvl}
        poolCount={stats.poolCount}
      />

      {/* Tabs + actions */}
      <div className="flex items-center justify-between gap-3 mb-4 flex-wrap">
        <div
          className="flex items-center gap-1 rounded-full bg-muted/35 p-1"
          role="tablist"
          aria-label="Liquidity explore"
        >
          {(
            [
              { id: "positions", label: "Positions" },
              { id: "pools", label: "Pools" },
              { id: "tokens", label: "Tokens" },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className={`rounded-full px-3.5 py-2 text-[13px] font-semibold transition-colors ${
                tab === t.id
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={openNewPosition}
          className="rounded-full bg-foreground text-background hover:opacity-90 px-3.5 py-2 text-[13px] font-semibold transition-opacity"
        >
          + New position
        </button>
      </div>

      {/* Search + filters (pools / tokens) */}
      {tab !== "positions" && (
        <div className="flex items-center gap-2 mb-4 flex-wrap">
          <div className="relative flex-1 min-w-[200px] max-w-md">
            <svg
              className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground/60"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                tab === "pools" ? "Search pools" : "Search tokens"
              }
              className="w-full rounded-full bg-muted/40 border border-border/40 pl-10 pr-4 py-2.5 text-[14px] text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:border-border focus:bg-muted/55 transition-colors"
            />
          </div>
          {tab === "pools" && (
            <div
              className="flex rounded-full bg-muted/40 p-0.5"
              role="group"
              aria-label="Filter by protocol"
            >
              {(
                [
                  { id: "all", label: "All" },
                  { id: "v3", label: "V3" },
                  { id: "v2", label: "V2" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setVersionFilter(opt.id)}
                  className={`rounded-full px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                    versionFilter === opt.id
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}
          <div
            className="flex rounded-full bg-muted/40 p-0.5"
            role="group"
            aria-label="Sort"
          >
            {(
              [
                { id: "volume", label: "1D vol" },
                { id: "tvl", label: "TVL" },
                { id: "apr", label: "APR" },
                { id: "change", label: "1D %" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setSortBy(opt.id)}
                className={`rounded-full px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                  sortBy === opt.id
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Positions */}
      {tab === "positions" && (
        <section>
          <p className="text-[13px] text-muted-foreground mb-4">
            Your Nest liquidity on Robinhood Chain. Explore pools and tokens
            in-app — swap and add liquidity without leaving Nest.
          </p>

          {!isConnected ? (
            <div className="rounded-[28px] border border-border/40 bg-muted/25 px-6 py-14 text-center">
              <div className="text-[18px] font-semibold mb-1">No positions</div>
              <p className="text-[14px] text-muted-foreground max-w-sm mx-auto mb-6">
                Connect a wallet to see your liquidity, or browse Nest pools
                to open a position.
              </p>
              <div className="flex items-center justify-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => setWalletOpen(true)}
                  className="rounded-full bg-muted/60 hover:bg-muted px-5 py-2.5 text-[14px] font-semibold transition-colors"
                >
                  Connect wallet
                </button>
                <button
                  type="button"
                  onClick={() => setTab("pools")}
                  className="rounded-full bg-foreground text-background px-5 py-2.5 text-[14px] font-semibold hover:opacity-90 transition-opacity"
                >
                  Explore pools
                </button>
              </div>
            </div>
          ) : openPositions.length === 0 ? (
            <div className="rounded-[28px] border border-border/40 bg-muted/25 px-6 py-14 text-center">
              <div className="text-[18px] font-semibold mb-1">No positions</div>
              <p className="text-[14px] text-muted-foreground max-w-sm mx-auto mb-6">
                Your open V3 NFT positions show up here. Browse Nest pools to
                provide liquidity, or swap into a token first.
              </p>
              <div className="flex items-center justify-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => setTab("pools")}
                  className="rounded-full bg-muted/60 hover:bg-muted px-5 py-2.5 text-[14px] font-semibold transition-colors"
                >
                  Explore pools
                </button>
                <button
                  type="button"
                  onClick={openNewPosition}
                  className="rounded-full bg-foreground text-background px-5 py-2.5 text-[14px] font-semibold hover:opacity-90 transition-opacity"
                >
                  New position
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {openPositions.map((pos) => {
                const pool = poolForPosition(pos);
                return (
                  <button
                    key={String(pos.tokenId)}
                    type="button"
                    onClick={() => pool && openPool(pool)}
                    className="w-full rounded-[24px] bg-muted/30 hover:bg-muted/45 border border-border/30 px-4 py-4 flex items-center gap-3 text-left transition-colors"
                  >
                    {pool ? (
                      <PairIcons pool={pool} size={32} />
                    ) : (
                      <div className="h-8 w-8 rounded-full bg-muted" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-[15px] font-semibold truncate">
                        {pool
                          ? pairLabel(pool)
                          : `Position #${pos.tokenId.toString()}`}
                      </div>
                      <div className="text-[12px] text-muted-foreground">
                        v3 · {formatFeePercent(pos.fee)} · #
                        {pos.tokenId.toString()}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-[14px] font-semibold tabular-nums">
                        In range
                      </div>
                      <div className="text-[12px] text-muted-foreground">
                        Manage
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {/* Top pools — fill the page when positions are empty (and still useful when not) */}
          <div className="mt-8">
            <div className="flex items-center justify-between gap-3 mb-3">
              <div>
                <h2 className="text-[17px] font-semibold tracking-tight">
                  Top pools
                </h2>
                <p className="text-[12px] text-muted-foreground">
                  Highest TVL on Nest — swap or add liquidity in one click
                </p>
              </div>
              <button
                type="button"
                onClick={() => setTab("pools")}
                className="rounded-full bg-muted/50 hover:bg-muted px-3 py-1.5 text-[12px] font-semibold text-muted-foreground hover:text-foreground transition-colors shrink-0"
              >
                View all
              </button>
            </div>

            {loading ? (
              <div className="space-y-2">
                {Array.from({ length: 5 }).map((_, i) => (
                  <div
                    key={i}
                    className="h-[68px] rounded-[22px] bg-muted/25 animate-pulse"
                  />
                ))}
              </div>
            ) : topPools.length === 0 ? (
              <div className="rounded-[22px] border border-border/40 bg-muted/20 px-5 py-8 text-center text-[13px] text-muted-foreground">
                No pools indexed yet.
              </div>
            ) : (
              <div className="space-y-2">
                {topPools.map((pool, idx) => {
                  const ch = changeForPool(pool);
                  const up = ch == null ? null : ch >= 0;
                  return (
                    <div
                      key={pool.poolHash}
                      className="rounded-[22px] bg-muted/30 border border-border/25 px-3.5 py-3 flex items-center gap-3"
                    >
                      <span className="w-5 text-[12px] text-muted-foreground/50 tabular-nums shrink-0 text-center">
                        {idx + 1}
                      </span>
                      <Link
                        href={`/pair/${encodePoolNameForUrl(pool.poolHash)}`}
                        className="flex items-center gap-2.5 min-w-0 flex-1 hover:opacity-80 transition-opacity"
                      >
                        <PairIcons pool={pool} size={30} />
                        <div className="min-w-0">
                          <div className="text-[14px] font-semibold truncate">
                            {pairLabel(pool)}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {pool.version} · {formatFeePercent(pool.fee)} · TVL{" "}
                            {formatUsd(pool.tvl)}
                          </div>
                        </div>
                      </Link>
                      <div className="text-right shrink-0 hidden sm:block mr-1">
                        <div className="text-[13px] font-semibold tabular-nums">
                          {formatApr(pool.apr)} APR
                        </div>
                        <div
                          className={`text-[11px] tabular-nums ${
                            up == null
                              ? "text-muted-foreground"
                              : up
                                ? "text-green-500"
                                : "text-red-500"
                          }`}
                        >
                          {formatPct(ch)} 1D
                        </div>
                      </div>
                      <Link
                        href={poolSwapHref(pool)}
                        className="rounded-full bg-muted/60 hover:bg-muted px-3 py-1.5 text-[12px] font-semibold transition-colors shrink-0"
                      >
                        Swap
                      </Link>
                      <button
                        type="button"
                        onClick={() => openPool(pool)}
                        className="rounded-full bg-foreground text-background text-[12px] font-semibold px-3 py-1.5 hover:opacity-90 transition-opacity shrink-0"
                      >
                        Add
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Pools explore table */}
      {tab === "pools" && (
        <section className="rounded-[28px] border border-border/40 bg-muted/15 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-[13px]">
              <thead>
                <tr className="border-b border-border/40 text-muted-foreground">
                  <th className="px-4 py-3 text-left font-medium w-10">#</th>
                  <th className="px-2 py-3 text-left font-medium">Pool</th>
                  <th className="px-2 py-3 text-right font-medium">TVL</th>
                  <th className="px-2 py-3 text-right font-medium">1D vol</th>
                  <th className="px-2 py-3 text-right font-medium">APR</th>
                  <th className="px-2 py-3 text-right font-medium">1D</th>
                  <th className="px-2 py-3 text-right font-medium">Chart</th>
                  <th className="px-4 py-3 text-right font-medium">Trade</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  Array.from({ length: 8 }).map((_, i) => (
                    <tr key={i} className="border-b border-border/25">
                      <td colSpan={8} className="px-4 py-3">
                        <div className="h-10 rounded-xl bg-muted/30 animate-pulse" />
                      </td>
                    </tr>
                  ))
                ) : sortedPools.length === 0 ? (
                  <tr>
                    <td
                      colSpan={8}
                      className="px-4 py-12 text-center text-muted-foreground"
                    >
                      No pools found.
                    </td>
                  </tr>
                ) : (
                  sortedPools.map((pool, idx) => {
                    const ch = changeForPool(pool);
                    const up = ch == null ? null : ch >= 0;
                    return (
                      <tr
                        key={pool.poolHash}
                        className="border-b border-border/25 hover:bg-muted/25 transition-colors"
                      >
                        <td className="px-4 py-3 text-muted-foreground/60 tabular-nums">
                          {idx + 1}
                        </td>
                        <td className="px-2 py-3">
                          <Link
                            href={`/pair/${encodePoolNameForUrl(pool.poolHash)}`}
                            className="flex items-center gap-2.5 min-w-0 hover:opacity-80 transition-opacity"
                          >
                            <PairIcons pool={pool} size={28} />
                            <div className="min-w-0">
                              <div className="font-semibold truncate">
                                {pairLabel(pool)}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                {pool.version} · {formatFeePercent(pool.fee)}
                              </div>
                            </div>
                          </Link>
                        </td>
                        <td className="px-2 py-3 text-right tabular-nums font-medium">
                          {formatUsd(pool.tvl)}
                        </td>
                        <td className="px-2 py-3 text-right tabular-nums">
                          {formatUsd(pool.volume24h)}
                        </td>
                        <td className="px-2 py-3 text-right tabular-nums font-semibold">
                          {formatApr(pool.apr)}
                        </td>
                        <td
                          className={`px-2 py-3 text-right tabular-nums font-medium ${
                            up == null
                              ? "text-muted-foreground"
                              : up
                                ? "text-green-500"
                                : "text-red-500"
                          }`}
                        >
                          {formatPct(ch)}
                        </td>
                        <td className="px-2 py-3">
                          <div className="flex justify-end">
                            <Sparkline
                              poolId={pool.poolHash}
                              positive={up}
                              enabled={idx < 24}
                            />
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center justify-end gap-1.5">
                            <Link
                              href={poolSwapHref(pool)}
                              className="rounded-full bg-muted/60 hover:bg-muted px-3 py-1.5 text-[12px] font-semibold transition-colors"
                            >
                              Swap
                            </Link>
                            <button
                              type="button"
                              onClick={() => openPool(pool)}
                              className="rounded-full bg-foreground text-background px-3 py-1.5 text-[12px] font-semibold hover:opacity-90 transition-opacity"
                            >
                              Add
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Tokens explore table */}
      {tab === "tokens" && (
        <section className="rounded-[28px] border border-border/40 bg-muted/15 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-[13px]">
              <thead>
                <tr className="border-b border-border/40 text-muted-foreground">
                  <th className="px-4 py-3 text-left font-medium w-10">#</th>
                  <th className="px-2 py-3 text-left font-medium">Token</th>
                  <th className="px-2 py-3 text-right font-medium">TVL</th>
                  <th className="px-2 py-3 text-right font-medium">1D vol</th>
                  <th className="px-2 py-3 text-right font-medium">1D</th>
                  <th className="px-2 py-3 text-right font-medium">Chart</th>
                  <th className="px-4 py-3 text-right font-medium">Trade</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  Array.from({ length: 8 }).map((_, i) => (
                    <tr key={i} className="border-b border-border/25">
                      <td colSpan={7} className="px-4 py-3">
                        <div className="h-10 rounded-xl bg-muted/30 animate-pulse" />
                      </td>
                    </tr>
                  ))
                ) : sortedTokens.length === 0 ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-12 text-center text-muted-foreground"
                    >
                      No tokens found.
                    </td>
                  </tr>
                ) : (
                  sortedTokens.map((token, idx) => {
                    const ch = priceChanges[token.address.toLowerCase()] ?? null;
                    const up = ch == null ? null : ch >= 0;
                    return (
                      <tr
                        key={token.address}
                        className="border-b border-border/25 hover:bg-muted/25 transition-colors"
                      >
                        <td className="px-4 py-3 text-muted-foreground/60 tabular-nums">
                          {idx + 1}
                        </td>
                        <td className="px-2 py-3">
                          <Link
                            href={`/token/${encodeURIComponent(token.address)}`}
                            className="flex items-center gap-2.5 min-w-0 hover:opacity-80 transition-opacity"
                          >
                            <TokenAvatar
                              symbol={token.symbol}
                              address={token.address}
                              image={token.image}
                              size={28}
                            />
                            <div className="min-w-0">
                              <div className="font-semibold truncate">
                                {token.symbol}
                              </div>
                              <div className="text-[11px] text-muted-foreground font-mono truncate">
                                {token.address.slice(0, 6)}…
                                {token.address.slice(-4)}
                                <span className="mx-1 opacity-40">·</span>
                                {token.poolCount} pool
                                {token.poolCount === 1 ? "" : "s"}
                              </div>
                            </div>
                          </Link>
                        </td>
                        <td className="px-2 py-3 text-right tabular-nums font-medium">
                          {formatUsd(token.tvl)}
                        </td>
                        <td className="px-2 py-3 text-right tabular-nums">
                          {formatUsd(token.volume24h)}
                        </td>
                        <td
                          className={`px-2 py-3 text-right tabular-nums font-medium ${
                            up == null
                              ? "text-muted-foreground"
                              : up
                                ? "text-green-500"
                                : "text-red-500"
                          }`}
                        >
                          {formatPct(ch)}
                        </td>
                        <td className="px-2 py-3">
                          <div className="flex justify-end">
                            <Sparkline
                              poolId={token.sparkPoolId}
                              positive={up}
                              enabled={idx < 24}
                            />
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center justify-end gap-1.5">
                            <Link
                              href={swapHref(token.address)}
                              className="rounded-full bg-primary text-primary-foreground px-3 py-1.5 text-[12px] font-semibold hover:brightness-110 transition-all"
                            >
                              Swap
                            </Link>
                            <button
                              type="button"
                              onClick={() => openPool(token.bestPool)}
                              className="rounded-full bg-muted/60 hover:bg-muted px-3 py-1.5 text-[12px] font-semibold transition-colors"
                            >
                              Add
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {active != null && (
        <LiquidityModal
          pool={active}
          pools={pools}
          holdings={holdings}
          holdingsLoading={holdingsLoading}
          onClose={closeModal}
        />
      )}
      <WalletConnectModal
        open={walletOpen}
        onClose={() => setWalletOpen(false)}
      />
    </div>
  );
}

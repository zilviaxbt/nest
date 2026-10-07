"use client";

/**
 * Liquidity Pools — Aurora Wave 4 INTEL surface (docs/AURORA.md → Rollout
 * waves). Skin-only migration: fetch sites, tab/sort/filter state and the
 * LP flow logic are untouched. Pools/Tokens tables inherit the Wave-1
 * organism grammar (var(--row-h), .terminal-title thead with the 8px ▼
 * sort mark, .num numerics, the delta ladder via lib/market-format,
 * em-dash loading); the header carries the density toggle and a data-age
 * tick stamped at the /api/defi-pools fetch site.
 */

import { useEffect, useMemo, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { encodePoolNameForUrl } from "@/lib/utils";
import { shouldReversePair } from "@/lib/pair-reverse";
import {
  formatAprPercent,
  formatUsdCompactCents,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";
import { deltaCell } from "@/lib/market-format";
import { useEffectiveTableDensity } from "@/lib/hooks/useDensity";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import { formatFeePercent, WETH_ADDRESS } from "@/lib/liquidity/constants";
import { LiquidityModal } from "@/components/defi/LiquidityModal";
import { poolForPosition } from "@/components/defi/lp-shared";
import { NewPositionFlow } from "@/components/defi/NewPositionFlow";
import { NestExploreStats } from "@/components/defi/NestExploreStats";
import { Sparkline } from "@/components/defi/Sparkline";
import { WhenVisible } from "@/components/home/WhenVisible";
import { SparkPlaceholder } from "@/components/pairs/PairTable";
import { btnPrimaryOutline, btnRowAdd, btnSecondary } from "@/components/ui/button-recipes";
import { WidgetDataAge } from "@/components/mynest/WidgetDataAge";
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

/** One-shot page fetch; anything older than 2 minutes is honestly stale. */
const FEED_BUDGET_MS = 120_000;

/** Epoch ms of this page's last successful /api/defi-pools payload — the
 * module stamp read by the header data-age tick via getter (same pattern as
 * the My Nest LiquidityWidget's stamp for its own fetch site). */
let defiPageLastFetchMs: number | null = null;

export function getDefiPageLastFetch(): number | null {
  return defiPageLastFetchMs;
}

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
  const letter = tokenAvatarLetter(symbol);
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
  // Letter fallback rides the clamped per-token identity var — round market
  // object, token-tinted, zero raw color literals (PairTable's pattern).
  return (
    <span
      className="inline-flex items-center justify-center rounded-full bg-token-accent/20 text-token-accent font-bold shrink-0 ring-2 ring-card"
      style={
        {
          width: size,
          height: size,
          fontSize: size * 0.38,
          "--token-accent": tokenAccentTriple(symbol),
        } as CSSProperties
      }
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
    <div className="flex items-center -space-x-1.5 shrink-0">
      <TokenAvatar {...a} size={size} />
      <TokenAvatar {...b} size={size} />
    </div>
  );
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

/* ── Component-grammar button recipes — shared with the screener table. ── */
const primaryBtn = btnPrimaryOutline;
const secondaryBtn = btnSecondary;

/** Plain (non-sortable) header cell — .terminal-title furniture. */
function Th({
  children,
  align = "left",
  className = "",
}: {
  children?: ReactNode;
  align?: "left" | "right";
  className?: string;
}) {
  return (
    <th
      className={`terminal-title h-8 px-2 align-middle font-medium whitespace-nowrap ${
        align === "right" ? "text-right" : "text-left"
      } ${className}`}
    >
      {children}
    </th>
  );
}

/** Sortable header cell — same voice, plus the 8px ▼ in primary when active. */
function SortTh({
  label,
  sortKey,
  current,
  onSort,
}: {
  label: string;
  sortKey: SortKey;
  current: SortKey;
  onSort: (by: SortKey) => void;
}) {
  const active = current === sortKey;
  return (
    <th
      className="terminal-title h-8 px-2 align-middle text-right font-medium whitespace-nowrap"
      aria-sort={active ? "descending" : undefined}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        data-active={active || undefined}
        className="inline-flex items-center gap-0.5 align-middle transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {label}
        {active && (
          <span aria-hidden className="text-[8px] leading-none text-primary">
            ▼
          </span>
        )}
      </button>
    </th>
  );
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
  /** The NFT a "Manage" click opened the modal for, so its Remove tab selects it. */
  const [activePosition, setActivePosition] = useState<bigint | null>(null);
  const [positions, setPositions] = useState<V3Position[]>([]);
  const [walletOpen, setWalletOpen] = useState(false);
  const [tab, setTab] = useState<MainTab>("positions");
  const [sortBy, setSortBy] = useState<SortKey>("volume");
  const [versionFilter, setVersionFilter] = useState<"all" | "v2" | "v3">(
    "all"
  );
  const [priceChanges, setPriceChanges] = useState<Record<string, number>>({});

  // Delta ladder collapses to 3 steps in dense/pit (DECISION D5).
  const density = useEffectiveTableDensity();

  const openNewPosition = () => setActive(null);
  const openPool = (pool: DefiPoolDto, tokenId: bigint | null = null) => {
    setActivePosition(tokenId);
    setActive(pool);
  };
  const closeModal = () => {
    setActive(undefined);
    setActivePosition(null);
  };

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/defi-pools");
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data)) {
            defiPageLastFetchMs = Date.now();
            setPools(data);
          }
        }
      } catch {
        /* ignore */
      }
      setLoading(false);
    })();
  }, []);

  // Deep link: /defi?pool=0x… opens that pool's liquidity modal once the list
  // lands. The screener's "Add" row action lands here, so the button commits to
  // a real pool instead of dropping the user on an unfiltered page. Runs once
  // per pool id — reopening after a manual close would be a trap.
  const [handledPoolParam, setHandledPoolParam] = useState<string | null>(null);
  useEffect(() => {
    if (pools.length === 0) return;
    const wanted = new URLSearchParams(window.location.search).get("pool");
    if (!wanted || handledPoolParam === wanted) return;
    setHandledPoolParam(wanted);
    const match = pools.find(
      (p) => p.poolHash.toLowerCase() === wanted.toLowerCase(),
    );
    if (!match) return;
    setTab("pools");
    setActive(match);
  }, [pools, handledPoolParam]);

  useEffect(() => {
    if (!address || !isConnected) {
      setPositions([]);
      return;
    }
    // fetchV3Positions is a multi-second sequence of on-chain reads, so a
    // wallet switch (or disconnect) can outrun it — the cancelled flag keeps
    // the previous wallet's positions from landing under the new one. Same
    // guard as LiquidityWidget's copy of this call.
    let cancelled = false;
    fetchV3Positions(address as Address)
      .then((rows) => {
        if (!cancelled) setPositions(rows);
      })
      .catch(() => {
        if (!cancelled) setPositions([]);
      });
    return () => {
      cancelled = true;
    };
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
    <div className="max-w-6xl mx-auto space-y-4">
      {/* No page title: the app header's breadcrumb already says INTEL /
          LIQUIDITY POOLS. This page has no description line, so its data-age
          tick rides the tab row below, beside the primary action. */}
      <NestExploreStats
        volume24h={stats.volume24h}
        tvl={stats.tvl}
        v2Tvl={stats.v2Tvl}
        v3Tvl={stats.v3Tvl}
        poolCount={stats.poolCount}
      />

      {/* Page-level tabs (active = 2px bottom bar in primary — the heat edge
          rotated) + the one primary action. */}
      <div className="flex items-end justify-between gap-3 border-b border-border">
        <div className="flex items-center" role="tablist" aria-label="Liquidity explore">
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
              className={`relative h-9 px-3 text-[13px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                tab === t.id
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t.label}
              {tab === t.id && (
                <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" />
              )}
            </button>
          ))}
        </div>
        <div className="mb-1.5 flex shrink-0 items-center gap-3">
          <WidgetDataAge
            getLastUpdated={getDefiPageLastFetch}
            budgetMs={FEED_BUDGET_MS}
            label="pools feed"
          />
          <button
            type="button"
            onClick={openNewPosition}
            className={`${primaryBtn} h-9 px-4 text-[13px]`}
          >
            New position
          </button>
        </div>
      </div>

      {/* Search + filters (pools / tokens) */}
      {tab !== "positions" && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] max-w-md flex-1">
            <svg
              className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/60"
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
              className="h-9 w-full rounded border border-border bg-input pl-9 pr-3 text-[13px] text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30"
            />
          </div>
          {tab === "pools" && (
            <div
              className="inline-flex items-center rounded border border-border p-0.5"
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
                  aria-pressed={versionFilter === opt.id}
                  onClick={() => setVersionFilter(opt.id)}
                  className={`h-7 rounded px-3 text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                    versionFilter === opt.id
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Positions */}
      {tab === "positions" && (
        <section className="space-y-4">
          <p className="text-[13px] text-muted-foreground">
            Your Nest liquidity on Robinhood Chain. Explore pools and tokens
            in-app — swap and add liquidity without leaving Nest.
          </p>

          {!isConnected ? (
            <div className="rounded border border-border bg-card px-6 py-14 text-center">
              <div className="mb-1 text-[18px] font-semibold">No positions</div>
              <p className="mx-auto mb-6 max-w-sm text-[13px] text-muted-foreground">
                Connect a wallet to see your liquidity, or browse Nest pools
                to open a position.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setWalletOpen(true)}
                  className={`${secondaryBtn} h-9 px-4 text-[13px]`}
                >
                  Connect wallet
                </button>
                <button
                  type="button"
                  onClick={() => setTab("pools")}
                  className={`${primaryBtn} h-9 px-4 text-[13px]`}
                >
                  Explore pools
                </button>
              </div>
            </div>
          ) : openPositions.length === 0 ? (
            <div className="rounded border border-border bg-card px-6 py-14 text-center">
              <div className="mb-1 text-[18px] font-semibold">No positions</div>
              <p className="mx-auto mb-6 max-w-sm text-[13px] text-muted-foreground">
                Your open V3 NFT positions show up here. Browse Nest pools to
                provide liquidity, or swap into a token first.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setTab("pools")}
                  className={`${secondaryBtn} h-9 px-4 text-[13px]`}
                >
                  Explore pools
                </button>
                <button
                  type="button"
                  onClick={openNewPosition}
                  className={`${primaryBtn} h-9 px-4 text-[13px]`}
                >
                  New position
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {openPositions.map((pos) => {
                const pool = poolForPosition(pools, pos);
                return (
                  <button
                    key={String(pos.tokenId)}
                    type="button"
                    onClick={() => pool && openPool(pool, pos.tokenId)}
                    className="flex w-full items-center gap-3 rounded border border-border bg-card px-4 py-3 text-left transition-colors duration-150 hover:border-foreground/25 hover:bg-primary/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    {pool ? (
                      <PairIcons pool={pool} size={32} />
                    ) : (
                      <div className="h-8 w-8 rounded-full bg-muted" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[14px] font-semibold">
                        {pool
                          ? pairLabel(pool)
                          : `Position #${pos.tokenId.toString()}`}
                      </div>
                      <div className="num text-[10px] text-muted-foreground">
                        v3 · {formatFeePercent(pos.fee)} · #
                        {pos.tokenId.toString()}
                      </div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="text-[13px] font-semibold">In range</div>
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
          <div className="pt-4">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold">Top pools</h2>
                <p className="text-[12px] text-muted-foreground">
                  Highest TVL on Nest — swap or add liquidity in one click
                </p>
              </div>
              <button
                type="button"
                onClick={() => setTab("pools")}
                className={`${secondaryBtn} h-8 shrink-0 px-3 text-[12px]`}
              >
                View all
              </button>
            </div>

            {loading ? (
              // Geometry-only skeleton rows — no shimmer, no pulse.
              <div className="space-y-2">
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={i} className="skeleton h-14 rounded" />
                ))}
              </div>
            ) : topPools.length === 0 ? (
              <div className="rounded border border-border bg-card px-5 py-8 text-center text-[13px] text-muted-foreground">
                No pools indexed yet.
              </div>
            ) : (
              <div className="space-y-2">
                {topPools.map((pool, idx) => {
                  const delta = deltaCell(changeForPool(pool), { density });
                  return (
                    <div
                      key={pool.poolHash}
                      className="flex items-center gap-3 rounded border border-border bg-card px-3.5 py-2.5"
                    >
                      <span className="num w-5 shrink-0 text-center text-[12px] text-muted-foreground/50">
                        {idx + 1}
                      </span>
                      <Link
                        href={`/pair/${encodePoolNameForUrl(pool.poolHash)}`}
                        className="flex min-w-0 flex-1 items-center gap-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      >
                        <PairIcons pool={pool} size={28} />
                        <div className="min-w-0">
                          <div className="truncate text-[13px] font-semibold">
                            {pairLabel(pool)}
                          </div>
                          <div className="num text-[10px] text-muted-foreground">
                            {pool.version} · {formatFeePercent(pool.fee)} · TVL{" "}
                            {formatUsdCompactCents(pool.tvl)}
                          </div>
                        </div>
                      </Link>
                      <div className="mr-1 hidden shrink-0 text-right sm:block">
                        <div className="num text-[12px] font-semibold">
                          {formatAprPercent(pool.apr)} APR
                        </div>
                        <div className="num text-[11px]">
                          <span className={delta.className}>{delta.text}</span>{" "}
                          <span className="text-muted-foreground">1D</span>
                        </div>
                      </div>
                      <Link
                        href={poolSwapHref(pool)}
                        className={`${secondaryBtn} h-7 shrink-0 px-2.5 text-[12px]`}
                      >
                        Swap
                      </Link>
                      <button
                        type="button"
                        onClick={() => openPool(pool)}
                        className={`${btnRowAdd} h-7 shrink-0 px-2.5 text-[12px]`}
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

      {/* Pools explore table — the Wave-1 organism grammar */}
      {tab === "pools" && (
        <section className="overflow-x-auto rounded border border-border bg-card">
          <table className="screener-table w-full min-w-[720px] text-[length:var(--table-fs)]">
            <thead>
              <tr className="border-b border-border">
                <Th className="w-8">#</Th>
                <Th>Pool</Th>
                <SortTh label="TVL" sortKey="tvl" current={sortBy} onSort={setSortBy} />
                <SortTh label="Vol 24h" sortKey="volume" current={sortBy} onSort={setSortBy} />
                <SortTh label="APR" sortKey="apr" current={sortBy} onSort={setSortBy} />
                <SortTh label="%24H" sortKey="change" current={sortBy} onSort={setSortBy} />
                <Th align="right">Chart</Th>
                <Th align="right">Trade</Th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                Array.from({ length: 8 }).map((_, i) => (
                  <tr key={i} className="h-[var(--row-h)]">
                    <td colSpan={8} className="px-2 py-1">
                      <div className="skeleton h-4 rounded" />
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
                  const delta = deltaCell(changeForPool(pool), { density });
                  return (
                    <tr
                      key={pool.poolHash}
                      className={`h-[var(--row-h)] ${delta.rowEdgeClass}`}
                    >
                      <td className="num px-2 py-0 text-muted-foreground/50 whitespace-nowrap">
                        {idx + 1}
                      </td>
                      <td className="px-2 py-0 whitespace-nowrap">
                        <Link
                          href={`/pair/${encodePoolNameForUrl(pool.poolHash)}`}
                          className="flex min-w-0 items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                        >
                          <PairIcons pool={pool} size={20} />
                          <span className="pair-label font-semibold transition-colors">
                            {pairLabel(pool)}
                          </span>
                          <span className="num text-[10px] text-muted-foreground">
                            {pool.version} · {formatFeePercent(pool.fee)}
                          </span>
                        </Link>
                      </td>
                      <td className="num px-2 py-0 text-right font-medium whitespace-nowrap">
                        {formatUsdCompactCents(pool.tvl)}
                      </td>
                      <td className="num px-2 py-0 text-right whitespace-nowrap">
                        {formatUsdCompactCents(pool.volume24h)}
                      </td>
                      <td className="num px-2 py-0 text-right font-semibold whitespace-nowrap">
                        {formatAprPercent(pool.apr)}
                      </td>
                      <td className="num px-2 py-0 text-right whitespace-nowrap">
                        <span className={delta.className}>{delta.text}</span>
                      </td>
                      <td className="px-2 py-0">
                        <div className="flex justify-end">
                          {/* Visibility-gated rather than capped at a row index,
                              so rows below the fold fill in as you scroll. */}
                          <WhenVisible fallback={<SparkPlaceholder />} minHeight={20}>
                            <Sparkline
                              poolId={pool.poolHash}
                              positive={
                                delta.direction === "flat" ? null : delta.direction === "up"
                              }
                              width={80}
                              height={20}
                            />
                          </WhenVisible>
                        </div>
                      </td>
                      <td className="px-2 py-0 whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1.5">
                          <Link
                            href={poolSwapHref(pool)}
                            className={`${secondaryBtn} h-6 px-2 text-[11px]`}
                          >
                            Swap
                          </Link>
                          <button
                            type="button"
                            onClick={() => openPool(pool)}
                            className={`${btnRowAdd} h-6 px-2 text-[11px]`}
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
        </section>
      )}

      {/* Tokens explore table — same organism */}
      {tab === "tokens" && (
        <section className="overflow-x-auto rounded border border-border bg-card">
          <table className="screener-table w-full min-w-[680px] text-[length:var(--table-fs)]">
            <thead>
              <tr className="border-b border-border">
                <Th className="w-8">#</Th>
                <Th>Token</Th>
                <SortTh label="TVL" sortKey="tvl" current={sortBy} onSort={setSortBy} />
                <SortTh label="Vol 24h" sortKey="volume" current={sortBy} onSort={setSortBy} />
                <SortTh label="%24H" sortKey="change" current={sortBy} onSort={setSortBy} />
                <Th align="right">Chart</Th>
                <Th align="right">Trade</Th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                Array.from({ length: 8 }).map((_, i) => (
                  <tr key={i} className="h-[var(--row-h)]">
                    <td colSpan={7} className="px-2 py-1">
                      <div className="skeleton h-4 rounded" />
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
                  const delta = deltaCell(
                    priceChanges[token.address.toLowerCase()] ?? null,
                    { density }
                  );
                  return (
                    <tr
                      key={token.address}
                      className={`h-[var(--row-h)] ${delta.rowEdgeClass}`}
                    >
                      <td className="num px-2 py-0 text-muted-foreground/50 whitespace-nowrap">
                        {idx + 1}
                      </td>
                      <td className="px-2 py-0 whitespace-nowrap">
                        <Link
                          href={`/token/${encodeURIComponent(token.address)}`}
                          className="flex min-w-0 items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                        >
                          <TokenAvatar
                            symbol={token.symbol}
                            address={token.address}
                            image={token.image}
                            size={20}
                          />
                          <span className="pair-label font-semibold transition-colors">
                            {token.symbol}
                          </span>
                          <span className="num text-[10px] text-muted-foreground">
                            {token.address.slice(0, 6)}…{token.address.slice(-4)}
                            <span className="mx-1 opacity-40">·</span>
                            {token.poolCount} pool
                            {token.poolCount === 1 ? "" : "s"}
                          </span>
                        </Link>
                      </td>
                      <td className="num px-2 py-0 text-right font-medium whitespace-nowrap">
                        {formatUsdCompactCents(token.tvl)}
                      </td>
                      <td className="num px-2 py-0 text-right whitespace-nowrap">
                        {formatUsdCompactCents(token.volume24h)}
                      </td>
                      <td className="num px-2 py-0 text-right whitespace-nowrap">
                        <span className={delta.className}>{delta.text}</span>
                      </td>
                      <td className="px-2 py-0">
                        <div className="flex justify-end">
                          <WhenVisible fallback={<SparkPlaceholder />} minHeight={20}>
                            <Sparkline
                              poolId={token.sparkPoolId}
                              positive={
                                delta.direction === "flat" ? null : delta.direction === "up"
                              }
                              width={80}
                              height={20}
                            />
                          </WhenVisible>
                        </div>
                      </td>
                      <td className="px-2 py-0 whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1.5">
                          <Link
                            href={swapHref(token.address)}
                            className={`${primaryBtn} h-6 px-2 text-[11px]`}
                          >
                            Swap
                          </Link>
                          <button
                            type="button"
                            onClick={() => openPool(token.bestPool)}
                            className={`${secondaryBtn} h-6 px-2 text-[11px]`}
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
        </section>
      )}

      {active != null && (
        <LiquidityModal
          pool={active}
          pools={pools}
          position={activePosition}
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

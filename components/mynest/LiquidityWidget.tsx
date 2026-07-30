"use client";

import { useEffect, useMemo, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Address } from "viem";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import { encodePoolNameForUrl } from "@/lib/utils";
import { shouldReversePair } from "@/lib/pair-reverse";
import { formatFeePercent } from "@/lib/liquidity/constants";
import { fetchV3Positions, type V3Position } from "@/lib/liquidity/actions";
import { knownTokenLogo } from "@/lib/known-token-logos";
import { useWallet } from "@/lib/wallet/context";
import { useWalletBalances } from "@/lib/swap/hooks/useWalletBalances";
import { LiquidityModal } from "@/components/defi/LiquidityModal";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";

type Tab = "positions" | "pools";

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

function pairLabel(pool: DefiPoolDto): string {
  const reversed = shouldReversePair(pool.token0, pool.token1);
  const a = reversed ? pool.token1 : pool.token0;
  const b = reversed ? pool.token0 : pool.token1;
  return `${a} / ${b}`;
}

function TokenAvatar({
  symbol,
  address,
  image,
  size = 24,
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

function PairIcons({ pool, size = 24 }: { pool: DefiPoolDto; size?: number }) {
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

/**
 * Compact Nest liquidity widget for My Nest. Shows TVL/volume stats, your V3
 * positions, and top pools — with in-place add/manage via LiquidityModal.
 */
export function LiquidityWidget() {
  const { address, isConnected } = useWallet();
  const { holdings, loading: holdingsLoading } = useWalletBalances(address);
  const [pools, setPools] = useState<DefiPoolDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [positions, setPositions] = useState<V3Position[]>([]);
  const [tab, setTab] = useState<Tab>("pools");
  const [active, setActive] = useState<DefiPoolDto | undefined>(undefined);
  const [walletOpen, setWalletOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/defi-pools");
        if (res.ok) {
          const data = await res.json();
          if (!cancelled && Array.isArray(data)) setPools(data);
        }
      } catch {
        /* ignore */
      }
      if (!cancelled) setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!address || !isConnected) {
      setPositions([]);
      return;
    }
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

  const stats = useMemo(() => {
    let tvl = 0;
    let volume24h = 0;
    for (const p of pools) {
      tvl += p.tvl || 0;
      volume24h += p.volume24h || 0;
    }
    return { tvl, volume24h, poolCount: pools.length };
  }, [pools]);

  const topPools = useMemo(
    () => [...pools].sort((a, b) => b.tvl - a.tvl).slice(0, 8),
    [pools]
  );

  const openPositions = positions.filter((p) => p.liquidity > 0n);

  const poolForPosition = (pos: V3Position): DefiPoolDto | undefined => {
    const a = pos.token0.toLowerCase();
    const b = pos.token1.toLowerCase();
    return pools.find((p) => {
      const t0 = p.token0Address.toLowerCase();
      const t1 = p.token1Address.toLowerCase();
      return (t0 === a && t1 === b) || (t0 === b && t1 === a);
    });
  };

  return (
    <>
      <div className="flex h-full min-h-0 flex-col gap-2.5">
        {/* Stats */}
        <div className="grid grid-cols-3 gap-1.5">
          {[
            { label: "TVL", value: formatUsd(stats.tvl) },
            { label: "1D vol", value: formatUsd(stats.volume24h) },
            { label: "Pools", value: String(stats.poolCount || "—") },
          ].map((item) => (
            <div
              key={item.label}
              className="rounded-xl border border-border/50 bg-muted/25 px-2 py-1.5"
            >
              <div className="text-[13px] font-semibold tabular-nums leading-none">
                {loading ? "…" : item.value}
              </div>
              <div className="mt-0.5 text-[10px] text-muted-foreground">
                {item.label}
              </div>
            </div>
          ))}
        </div>

        {/* Tabs + actions */}
        <div className="flex items-center justify-between gap-2">
          <div
            className="flex items-center gap-0.5 rounded-full bg-muted/35 p-0.5 rgl-no-drag"
            role="tablist"
            aria-label="Liquidity"
          >
            {(
              [
                { id: "pools", label: "Pools" },
                { id: "positions", label: "Yours" },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={`rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  tab === t.id
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t.label}
                {t.id === "positions" && openPositions.length > 0
                  ? ` ${openPositions.length}`
                  : ""}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Link
              href="/defi"
              className="rgl-no-drag text-[11px] font-medium text-primary hover:text-primary/80"
            >
              Open →
            </Link>
            <Link
              href="/defi"
              className="rgl-no-drag rounded-full bg-foreground px-2.5 py-1 text-[11px] font-semibold text-background hover:opacity-90"
            >
              + New
            </Link>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-auto">
          {tab === "positions" ? (
            !isConnected ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-2 text-center">
                <p className="text-[12px] text-muted-foreground">
                  Connect a wallet to see your Nest liquidity positions.
                </p>
                <button
                  type="button"
                  onClick={() => setWalletOpen(true)}
                  className="rgl-no-drag rounded-full bg-primary px-3.5 py-1.5 text-[11px] font-semibold text-primary-foreground"
                >
                  Connect wallet
                </button>
              </div>
            ) : openPositions.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-2 text-center">
                <p className="text-[12px] text-muted-foreground">
                  No open V3 positions yet. Browse top pools to add liquidity.
                </p>
                <button
                  type="button"
                  onClick={() => setTab("pools")}
                  className="rgl-no-drag rounded-full bg-muted/60 px-3.5 py-1.5 text-[11px] font-semibold hover:bg-muted"
                >
                  Explore pools
                </button>
              </div>
            ) : (
              <div className="space-y-1.5">
                {openPositions.map((pos) => {
                  const pool = poolForPosition(pos);
                  return (
                    <button
                      key={String(pos.tokenId)}
                      type="button"
                      onClick={() => pool && setActive(pool)}
                      className="rgl-no-drag flex w-full items-center gap-2.5 rounded-xl border border-border/30 bg-muted/25 px-2.5 py-2 text-left transition-colors hover:bg-muted/40"
                    >
                      {pool ? (
                        <PairIcons pool={pool} />
                      ) : (
                        <div className="h-6 w-6 rounded-full bg-muted" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12px] font-semibold">
                          {pool
                            ? pairLabel(pool)
                            : `Position #${pos.tokenId.toString()}`}
                        </div>
                        <div className="text-[10px] text-muted-foreground">
                          v3 · {formatFeePercent(pos.fee)} · #
                          {pos.tokenId.toString()}
                        </div>
                      </div>
                      <span className="shrink-0 text-[10px] font-medium text-muted-foreground">
                        Manage
                      </span>
                    </button>
                  );
                })}
              </div>
            )
          ) : loading ? (
            <div className="space-y-1.5">
              {Array.from({ length: 5 }).map((_, i) => (
                <div
                  key={i}
                  className="h-12 animate-pulse rounded-xl bg-muted/25"
                />
              ))}
            </div>
          ) : topPools.length === 0 ? (
            <div className="flex h-full items-center justify-center px-2 text-center text-[12px] text-muted-foreground">
              No pools indexed yet.
            </div>
          ) : (
            <div className="space-y-1.5">
              {topPools.map((pool, idx) => (
                <div
                  key={pool.poolHash}
                  className="flex items-center gap-2 rounded-xl border border-border/25 bg-muted/25 px-2 py-1.5"
                >
                  <span className="w-4 shrink-0 text-center text-[10px] tabular-nums text-muted-foreground/50">
                    {idx + 1}
                  </span>
                  <Link
                    href={`/pair/${encodePoolNameForUrl(pool.poolHash)}`}
                    className="rgl-no-drag flex min-w-0 flex-1 items-center gap-2 hover:opacity-80"
                  >
                    <PairIcons pool={pool} />
                    <div className="min-w-0">
                      <div className="truncate text-[12px] font-semibold">
                        {pairLabel(pool)}
                      </div>
                      <div className="text-[10px] text-muted-foreground">
                        {pool.version} · {formatFeePercent(pool.fee)} ·{" "}
                        {formatUsd(pool.tvl)}
                      </div>
                    </div>
                  </Link>
                  <div className="hidden shrink-0 text-right sm:block">
                    <div className="text-[11px] font-semibold tabular-nums">
                      {formatApr(pool.apr)}
                    </div>
                    <div className="text-[9px] text-muted-foreground">APR</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActive(pool)}
                    className="rgl-no-drag shrink-0 rounded-full bg-foreground px-2.5 py-1 text-[11px] font-semibold text-background hover:opacity-90"
                  >
                    Add
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {active ? (
        <LiquidityModal
          pool={active}
          pools={pools}
          holdings={holdings}
          holdingsLoading={holdingsLoading}
          onClose={() => setActive(undefined)}
        />
      ) : null}

      <WalletConnectModal
        open={walletOpen}
        onClose={() => setWalletOpen(false)}
      />
    </>
  );
}

"use client";

import { useEffect, useMemo, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Address } from "viem";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import {
  formatAprPercent,
  formatUsdCompactCents,
  tokenAvatarHue,
  tokenAvatarLetter,
} from "@/lib/format";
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
  const letter = tokenAvatarLetter(symbol);
  const hue = tokenAvatarHue(symbol);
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
    () => [...pools].sort((a, b) => b.tvl - a.tvl).slice(0, 10),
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
      <div className="flex h-full min-h-0 flex-col gap-2">
        {/* Stat band — hairline cells, terminal instrumentation style */}
        <div className="grid grid-cols-3 divide-x divide-border rounded-sm border border-border">
          {[
            { label: "TVL", value: formatUsdCompactCents(stats.tvl) },
            { label: "1D Vol", value: formatUsdCompactCents(stats.volume24h) },
            { label: "Pools", value: String(stats.poolCount || "—") },
          ].map((item) => (
            <div key={item.label} className="px-2 py-1">
              <div className="font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
                {item.label}
              </div>
              <div className="font-mono text-xs font-medium tabular-nums text-foreground">
                {loading ? "—" : item.value}
              </div>
            </div>
          ))}
        </div>

        {/* Tabs + actions */}
        <div className="flex items-center justify-between gap-2">
          <div
            className="rgl-no-drag flex items-center gap-1"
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
                className={`rounded-sm border px-2 py-0.5 font-mono text-[10px] uppercase tracking-widest transition-colors ${
                  tab === t.id
                    ? "border-primary/50 bg-primary/5 text-primary"
                    : "border-border text-muted-foreground hover:border-primary/40 hover:text-foreground"
                }`}
              >
                {t.label}
                {t.id === "positions" && openPositions.length > 0
                  ? ` ${openPositions.length}`
                  : ""}
              </button>
            ))}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Link
              href="/defi"
              className="rgl-no-drag rounded-sm border border-primary/40 px-2 py-0.5 font-mono text-[10px] uppercase tracking-widest text-primary transition-colors hover:bg-primary/10"
            >
              + New
            </Link>
            <Link
              href="/defi"
              className="rgl-no-drag font-mono text-[10px] uppercase tracking-widest text-muted-foreground transition-colors hover:text-primary"
            >
              Open →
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
                  className="rgl-no-drag rounded-md bg-primary px-3.5 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-widest text-primary-foreground hover:bg-primary/90"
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
                  className="rgl-no-drag rounded-md border border-border px-3.5 py-1.5 font-mono text-[10px] uppercase tracking-widest text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                >
                  Explore pools
                </button>
              </div>
            ) : (
              <div className="flex h-full min-h-0 flex-col">
                {openPositions.map((pos) => {
                  const pool = poolForPosition(pos);
                  return (
                    <button
                      key={String(pos.tokenId)}
                      type="button"
                      onClick={() => pool && setActive(pool)}
                      className="rgl-no-drag flex min-h-[24px] w-full flex-1 items-center gap-2 border-b border-border/40 px-1 text-left font-mono text-[11px] transition-colors last:border-0 hover:bg-primary/5"
                    >
                      {pool ? (
                        <PairIcons pool={pool} size={16} />
                      ) : (
                        <div className="h-4 w-4 rounded-full bg-muted" />
                      )}
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {pool
                          ? pairLabel(pool)
                          : `Position #${pos.tokenId.toString()}`}
                      </span>
                      <span className="hidden shrink-0 text-[10px] text-muted-foreground sm:inline">
                        v3 · {formatFeePercent(pos.fee)} · #{pos.tokenId.toString()}
                      </span>
                      <span className="shrink-0 rounded-sm border border-border px-1.5 py-0.5 text-[9px] uppercase tracking-widest text-muted-foreground transition-colors group-hover:text-foreground">
                        Manage
                      </span>
                    </button>
                  );
                })}
              </div>
            )
          ) : loading ? (
            <div>
              {Array.from({ length: 6 }).map((_, i) => (
                <div
                  key={i}
                  className="mb-1 h-6 motion-safe:animate-pulse rounded-sm bg-muted/25"
                />
              ))}
            </div>
          ) : topPools.length === 0 ? (
            <div className="flex h-full items-center justify-center px-2 text-center font-mono text-[11px] uppercase tracking-widest text-muted-foreground">
              No pools indexed
            </div>
          ) : (
            <div className="flex h-full min-h-0 flex-col">
              {topPools.map((pool, idx) => (
                <div
                  key={pool.poolHash}
                  className="flex min-h-[24px] flex-1 items-center gap-2 border-b border-border/40 px-1 font-mono text-[11px] last:border-0"
                >
                  <span className="w-3.5 shrink-0 text-right tabular-nums text-muted-foreground/50">
                    {idx + 1}
                  </span>
                  <Link
                    href={`/pair/${encodePoolNameForUrl(pool.poolHash)}`}
                    className="rgl-no-drag flex min-w-0 flex-1 items-center gap-2"
                  >
                    <PairIcons pool={pool} size={16} />
                    <span className="truncate font-medium text-foreground transition-colors hover:text-primary">
                      {pairLabel(pool)}
                    </span>
                    <span className="hidden shrink-0 text-[10px] text-muted-foreground sm:inline">
                      {pool.version} · {formatFeePercent(pool.fee)} ·{" "}
                      {formatUsdCompactCents(pool.tvl)}
                    </span>
                  </Link>
                  <span
                    className="shrink-0 tabular-nums text-[hsl(var(--success))]"
                    title="APR"
                  >
                    {formatAprPercent(pool.apr)}
                  </span>
                  <button
                    type="button"
                    onClick={() => setActive(pool)}
                    className="rgl-no-drag shrink-0 rounded-sm border border-primary/40 px-1.5 py-0.5 text-[9px] uppercase tracking-widest text-primary transition-colors hover:bg-primary/10"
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

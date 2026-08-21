"use client";

import { useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import { encodePoolNameForUrl, tokenDisplayName } from "@/lib/utils";
import {
  formatPercentCompact,
  formatUsdCompact,
  toFiniteNumber,
  tokenAvatarHue,
  tokenAvatarLetter,
} from "@/lib/format";
import { shouldReversePair } from "@/lib/pair-reverse";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { HotPairsFan } from "./HotPairsFan";
import { useTokenImages } from "@/lib/token-image-cache";
import type { Pool } from "@/lib/types";

function TokenImg({ name, size = 64 }: { name: string; size?: number }) {
  const letter = tokenAvatarLetter(name);
  const hue = tokenAvatarHue(name);
  return (
    <span
      className="inline-flex items-center justify-center rounded-full font-bold shrink-0"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.35,
        backgroundColor: `hsl(${hue} 25% 18%)`,
        color: `hsl(${hue} 40% 65%)`,
      }}
    >
      {letter}
    </span>
  );
}

type HotPair = {
  key: string;
  href: string;
  symbol: string;
  quote: string;
  image: string | null;
  volume24h: number;
  change24h: number | null;
  priceUsd: number | null;
};

function HotPairCard({ pair, rank }: { pair: HotPair; rank: number }) {
  const change = pair.change24h;
  return (
    <Link
      href={pair.href}
      className="group relative flex flex-col rounded-xl overflow-hidden border border-border/60 hover:border-primary/60 bg-gradient-to-b from-foreground/[0.03] to-transparent transition-all duration-200 hover:scale-[1.03] hover:brightness-110 hover:bg-foreground/[0.06]"
      style={{ transition: "all 0.2s, box-shadow 0.2s" }}
      onMouseEnter={(e) => {
        e.currentTarget.style.boxShadow =
          "0 0 20px 4px hsl(var(--primary) / 0.3), 0 0 40px 8px hsl(var(--primary) / 0.15)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.boxShadow = "none";
      }}
    >
      {/* Rank readout rides the image on its own solid L2 ground (theme-true
          in both polarities — a literal black/white pairing is not). */}
      <div className="absolute top-1.5 left-1.5 z-10 h-4 w-4 flex items-center justify-center rounded-full bg-popover/85 text-[8px] font-bold text-muted-foreground">
        {rank}
      </div>
      <div className="relative w-full aspect-[1/1] bg-black/20 overflow-hidden">
        {pair.image ? (
          <Image
            src={pair.image}
            alt={pair.symbol}
            fill
            unoptimized
            className="object-cover"
            onError={(e) => {
              (e.target as HTMLImageElement).style.display = "none";
            }}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <TokenImg name={pair.symbol} size={64} />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-transparent" />
        {change != null && (
          <div className="absolute top-1.5 right-1.5">
            <span
              className={`text-[7px] font-semibold px-1 py-[1px] rounded-full bg-popover/85 ${
                change > 0
                  ? "text-positive-text"
                  : change < 0
                    ? "text-negative-text"
                    : "text-muted-foreground"
              }`}
            >
              {formatPercentCompact(change, { decimals: 1 })}
            </span>
          </div>
        )}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          {/* Scrim-anchored ink stays literal white — the from-black/70 scrim
              guarantees its ground on any image in any theme. The primary
              hover recolor is dropped: a light theme's dark primary would
              sink into the scrim (the border + glow already carry hover). */}
          <div className="text-[11px] font-bold text-white transition-colors truncate">
            ${pair.symbol}
          </div>
          <div className="text-[7px] text-white/35 truncate">/{pair.quote}</div>
        </div>
      </div>
      <div className="px-1.5 py-1 space-y-0.5">
        <div>
          <div className="text-[6px] text-muted-foreground/40 uppercase tracking-wider">
            Vol 24h
          </div>
          <div className="text-[9px] font-medium tabular-nums text-foreground/90">
            {formatUsdCompact(pair.volume24h)}
          </div>
        </div>
      </div>
    </Link>
  );
}

function poolToHotPair(
  pool: Pool,
  images: Record<string, { image?: string | null }>
): HotPair {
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
  };
}

export function HotPairsSection({ hideHeader = false }: { hideHeader?: boolean } = {}) {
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
      if (byBase.size >= 12) break;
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

  const hottest = useMemo(
    () => hottestPools.map((p) => poolToHotPair(p, images)),
    [hottestPools, images]
  );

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
    <section className="min-w-0 w-full overflow-hidden">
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
      {/* lg+: the fanned-hand carousel (owner reference); below lg the
          familiar horizontal strip remains — the fan needs stage width. */}
      <div className="hidden lg:block">
        <HotPairsFan pairs={hottest} />
      </div>
      <div className="flex min-w-0 gap-2 overflow-x-auto py-6 -my-5 px-2 -mx-2 scrollbar-none lg:hidden">
        {hottest.map((pair, i) => (
          <div key={pair.key} className="flex-shrink-0 w-[100px] sm:w-[110px]">
            <HotPairCard pair={pair} rank={i + 1} />
          </div>
        ))}
      </div>
    </section>
  );
}

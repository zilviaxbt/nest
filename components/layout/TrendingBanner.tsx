"use client";

import { useState, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import { encodePoolNameForUrl } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
import { usePriceChanges } from "@/lib/price-change-cache";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { TRENDING_TOKENS } from "@/lib/trending";
import type { Pool } from "@/lib/types";

interface ResolvedToken {
  symbol: string;
  name: string;
  imageUrl: string | null;
  href: string;
  rank: number;
  change24h: number | null;
  assetId: string | null;
}

function TokenIcon({ symbol, imageUrl }: { symbol: string; imageUrl?: string | null }) {
  const [err, setErr] = useState(false);
  const letter = (symbol.replace("$", "").slice(0, 1) || "?").toUpperCase();
  const hue = (symbol.charCodeAt(1) * 17) % 360;

  if (imageUrl && !err) {
    return (
      <Image
        src={imageUrl}
        alt={symbol}
        width={16}
        height={16}
        className="h-4 w-4 rounded-full object-cover shrink-0"
        onError={() => setErr(true)}
        unoptimized
      />
    );
  }

  return (
    <span
      className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[7px] font-bold shrink-0"
      style={{ backgroundColor: `hsl(${hue} 35% 22%)`, color: `hsl(${hue} 50% 75%)` }}
    >
      {letter}
    </span>
  );
}

function toNum(v: string | number | null | undefined): number {
  if (v == null) return 0;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isFinite(n) ? n : 0;
}

/** Build banner tokens from curated list when set, else top pools by volume. */
function buildFromPools(pools: Pool[]): ResolvedToken[] {
  const curatedActive = TRENDING_TOKENS.filter((t) => t.symbol !== "????");

  if (curatedActive.length > 0) {
    return curatedActive.map((t, idx) => {
      const match = pools.find(
        (p) =>
          p.pool_name.includes(t.collection) ||
          p.token0_asset_id?.toLowerCase() === t.collection.toLowerCase() ||
          p.token0.toUpperCase() === t.symbol.replace(/^\$/, "").toUpperCase()
      );
      return {
        symbol: t.symbol,
        name: t.name,
        imageUrl: match?.token0_image ?? null,
        href: match
          ? `/pair/${encodePoolNameForUrl(match.pool_name)}`
          : `/search?q=${encodeURIComponent(t.name)}`,
        rank: idx + 1,
        change24h: null,
        assetId: match?.token0_asset_id ?? null,
      };
    });
  }

  // Dynamic: top volume pools on the active chain
  return [...pools]
    .sort((a, b) => toNum(b.volume_24h_usd) - toNum(a.volume_24h_usd))
    .slice(0, 10)
    .map((p, idx) => ({
      symbol: `$${p.token0}`,
      name: p.token0,
      imageUrl: p.token0_image ?? null,
      href: `/pair/${encodePoolNameForUrl(p.pool_name)}`,
      rank: idx + 1,
      change24h:
        (p as Pool & { price_change_24h?: number | null }).price_change_24h ?? null,
      assetId: p.token0_asset_id ?? null,
    }));
}

export function TrendingBanner() {
  const { pools } = usePoolsData(100);

  const baseResolved = useMemo(() => buildFromPools(pools), [pools]);

  const missingImageIds = useMemo(
    () =>
      baseResolved
        .filter((t) => t.assetId && !t.imageUrl)
        .map((t) => t.assetId as string),
    [baseResolved]
  );
  const images = useTokenImages(missingImageIds);

  const missingChangeIds = useMemo(
    () =>
      baseResolved
        .filter((t) => t.assetId && t.change24h == null)
        .map((t) => t.assetId as string),
    [baseResolved]
  );
  const priceChanges = usePriceChanges(missingChangeIds);

  const resolved = useMemo<ResolvedToken[]>(() => {
    return baseResolved.map((t) => ({
      ...t,
      imageUrl: t.imageUrl || (t.assetId ? images[t.assetId]?.image ?? null : null),
      change24h:
        t.change24h ??
        (t.assetId != null
          ? priceChanges[t.assetId] ?? priceChanges[t.assetId.toLowerCase()] ?? null
          : null),
    }));
  }, [baseResolved, images, priceChanges]);

  const looped = resolved.length > 0 ? [...resolved, ...resolved, ...resolved] : [];
  const slotCount = Math.max(resolved.length, 1);

  return (
    <div className="relative overflow-hidden border-b border-border/60 bg-[hsl(var(--sidebar))]">
      <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-primary/20 to-transparent" />

      <div className="relative flex items-center gap-2 px-3 py-1.5">
        <Link href="/trending" className="flex items-center gap-1 shrink-0 z-10 group">
          <span className="text-[10px] font-extrabold uppercase tracking-widest text-primary group-hover:text-primary/80 transition-colors">
            Trending
          </span>
        </Link>

        <div className="h-3.5 w-px bg-border/40 shrink-0" />

        <div className="overflow-hidden flex-1 mask-marquee">
          <div className="flex items-center gap-1 animate-marquee">
            {looped.length === 0
              ? Array.from({ length: 10 }).map((_, i) => (
                  <span
                    key={`empty-${i}`}
                    className="flex items-center gap-1.5 shrink-0 px-2 py-1 rounded-lg border border-dashed border-white/[0.06] bg-white/[0.015]"
                  >
                    <span className="text-[9px] font-bold tabular-nums shrink-0 text-muted-foreground/20">
                      #{(i % 10) + 1}
                    </span>
                    <span className="text-[10px] text-muted-foreground/20 italic whitespace-nowrap">
                      Loading…
                    </span>
                  </span>
                ))
              : looped.map((token, i) => {
                  const rank = (i % slotCount) + 1;
                  return (
                    <Link
                      key={`${token.symbol}-${i}`}
                      href={token.href}
                      className="group flex items-center gap-1.5 shrink-0 px-2 py-1 rounded-lg transition-all duration-200
                        bg-white/[0.03] border border-transparent
                        hover:bg-primary/[0.1] hover:border-primary/30
                        hover:shadow-[0_0_18px_hsl(var(--primary)/0.35),0_0_40px_hsl(var(--primary)/0.12)]
                        hover:scale-[1.04]"
                    >
                      <span
                        className={`text-[9px] font-bold tabular-nums shrink-0 ${
                          rank === 1
                            ? "text-primary"
                            : rank === 2
                              ? "text-slate-300"
                              : rank === 3
                                ? "text-orange-400/80"
                                : "text-muted-foreground/30"
                        }`}
                      >
                        #{rank}
                      </span>

                      <TokenIcon symbol={token.symbol} imageUrl={token.imageUrl} />

                      <span className="text-[11px] font-bold text-foreground/90 group-hover:text-primary transition-colors whitespace-nowrap">
                        {token.symbol}
                      </span>

                      {token.change24h != null && (
                        <span
                          className={`text-[10px] font-bold tabular-nums whitespace-nowrap ${
                            token.change24h > 0
                              ? "text-emerald-400"
                              : token.change24h < 0
                                ? "text-red-400"
                                : "text-muted-foreground/50"
                          }`}
                        >
                          {token.change24h > 0 ? "+" : ""}
                          {token.change24h.toFixed(1)}%
                        </span>
                      )}
                    </Link>
                  );
                })}
          </div>
        </div>

        <Link
          href="/dex-boost"
          className="ml-auto shrink-0 z-10 group relative flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[11px] font-extrabold uppercase tracking-wider transition-all
            bg-gradient-to-r from-red-600 via-orange-500 to-yellow-500
            text-white shadow-[0_0_14px_rgba(239,68,68,0.4)]
            hover:shadow-[0_0_22px_rgba(239,68,68,0.6)] hover:scale-[1.04]
            active:scale-[0.98]"
        >
          <span className="absolute inset-0 rounded-md bg-gradient-to-r from-red-500/40 via-orange-400/30 to-yellow-400/20 blur-sm animate-pulse pointer-events-none" />
          <svg
            className="relative h-3.5 w-3.5 shrink-0 drop-shadow-[0_0_4px_rgba(251,146,60,0.7)]"
            viewBox="0 0 24 24"
            fill="currentColor"
          >
            <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
          </svg>
          <span className="relative">DEX Boost</span>
        </Link>
      </div>
    </div>
  );
}

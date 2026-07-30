"use client";

import { useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import { encodePoolNameForUrl, tokenDisplayName } from "@/lib/utils";
import { shouldReversePair } from "@/lib/pair-reverse";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { useTokenImages } from "@/lib/token-image-cache";
import type { Pool } from "@/lib/types";

function toNum(v: string | number | null | undefined): number {
  if (v == null) return 0;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isFinite(n) ? n : 0;
}

function formatUsd(n: number): string {
  if (!n || !Number.isFinite(n)) return "—";
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (n >= 1) return "$" + n.toFixed(2);
  return "$" + n.toFixed(4);
}

function formatPct(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 1000) return (n > 0 ? "+" : "") + n.toFixed(0) + "%";
  return (n > 0 ? "+" : "") + n.toFixed(1) + "%";
}

function TokenImg({ name, size = 64 }: { name: string; size?: number }) {
  const letter = (name.slice(0, 1) || "?").toUpperCase();
  const hue = (name.charCodeAt(0) * 17) % 360;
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
      className="group relative flex flex-col rounded-xl overflow-hidden border border-white/[0.06] hover:border-primary/60 bg-gradient-to-b from-white/[0.03] to-transparent transition-all duration-200 hover:scale-[1.03] hover:brightness-110 hover:bg-white/[0.06]"
      style={{ transition: "all 0.2s, box-shadow 0.2s" }}
      onMouseEnter={(e) => {
        e.currentTarget.style.boxShadow =
          "0 0 20px 4px hsl(var(--primary) / 0.3), 0 0 40px 8px hsl(var(--primary) / 0.15)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.boxShadow = "none";
      }}
    >
      <div className="absolute top-1.5 left-1.5 z-10 h-4 w-4 flex items-center justify-center rounded-full bg-black/60 backdrop-blur text-[8px] font-bold text-white/60">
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
              className={`text-[7px] font-semibold px-1 py-[1px] rounded-full backdrop-blur ${
                change > 0
                  ? "bg-emerald-500/20 text-emerald-300"
                  : change < 0
                    ? "bg-red-500/20 text-red-300"
                    : "bg-white/10 text-white/50"
              }`}
            >
              {formatPct(change)}
            </span>
          </div>
        )}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="text-[11px] font-bold text-white group-hover:text-primary transition-colors truncate">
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
            {formatUsd(pair.volume24h)}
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
    volume24h: toNum(pool.volume_24h_usd),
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
      (a, b) => toNum(b.volume_24h_usd) - toNum(a.volume_24h_usd)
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
          <div className="flex items-center gap-3 mb-2">
            <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider">
              Hottest Pairs
            </h2>
          </div>
        )}
        <div className="flex gap-2 overflow-hidden">
          {Array.from({ length: 8 }).map((_, i) => (
            <div
              key={i}
              className="flex-shrink-0 w-[120px] aspect-[3/4] animate-pulse rounded-xl bg-white/[0.03]"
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
        <div className="flex items-center gap-3 mb-2">
          <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider">
            Hottest Pairs
          </h2>
          <span className="text-[10px] text-muted-foreground/40">top vol 24h</span>
          <Link
            href="/#live-dex-pairs"
            className="text-[10px] text-muted-foreground hover:text-foreground transition-colors ml-auto"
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
      <div className="flex min-w-0 gap-2 overflow-x-auto py-6 -my-5 px-2 -mx-2 scrollbar-none">
        {hottest.map((pair, i) => (
          <div key={pair.key} className="flex-shrink-0 w-[100px] sm:w-[110px]">
            <HotPairCard pair={pair} rank={i + 1} />
          </div>
        ))}
      </div>
    </section>
  );
}

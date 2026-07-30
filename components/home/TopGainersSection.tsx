"use client";

import { useMemo, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useTokenChanges } from "@/lib/hooks/useTokenChanges";
import type { TokenChangeEntry } from "@/lib/hooks/useTokenChanges";

/* ─── Helpers ─── */

function TokenImg({ name, size = 40 }: { name: string; size?: number }) {
  const letter = (name.slice(0, 1) || "?").toUpperCase();
  const hue = (name.charCodeAt(0) * 17) % 360;
  return (
    <span
      className="inline-flex items-center justify-center rounded-full font-bold shrink-0"
      style={{ width: size, height: size, fontSize: size * 0.35, backgroundColor: `hsl(${hue} 25% 18%)`, color: `hsl(${hue} 40% 65%)` }}
    >
      {letter}
    </span>
  );
}

function formatPct(n: number): string {
  if (Math.abs(n) >= 1000) return (n > 0 ? "+" : "") + n.toFixed(0) + "%";
  return (n > 0 ? "+" : "") + n.toFixed(2) + "%";
}

function formatPrice(n: number | null): string {
  if (n == null || n === 0) return "—";
  if (n >= 1000) return "$" + n.toFixed(0);
  if (n >= 1) return "$" + n.toFixed(2);
  if (n >= 0.0001) return "$" + n.toFixed(4);
  if (n > 0) return "$" + n.toFixed(8);
  return "—";
}

/* ─── Card (matching gainers-losers page, smaller) ─── */

function TokenCard({ entry, rank }: { entry: TokenChangeEntry; rank: number }) {
  const isGainer = entry.change24h > 0;
  return (
    <Link
      href={`/pair/${entry.poolAddress}`}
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
      {/* Rank badge */}
      <div className="absolute top-1.5 left-1.5 z-10 h-4 w-4 flex items-center justify-center rounded-full bg-black/60 backdrop-blur text-[8px] font-bold text-white/60">
        {rank}
      </div>

      {/* Token image hero */}
      <div className="relative w-full aspect-[1/1] bg-black/20 overflow-hidden">
        {entry.img ? (
          <Image
            src={entry.img}
            alt={entry.symbol}
            fill
            unoptimized
            className="object-cover"
            onError={(e) => {
              (e.target as HTMLImageElement).style.display = "none";
            }}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <TokenImg name={entry.symbol} size={48} />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-transparent" />

        {/* Change pill */}
        <div className="absolute top-1.5 right-1.5">
          <span className={`text-[7px] font-semibold px-1 py-[1px] rounded-full backdrop-blur ${
            isGainer ? "bg-emerald-500/20 text-emerald-300" : "bg-red-500/20 text-red-300"
          }`}>
            {formatPct(entry.change24h)}
          </span>
        </div>

        {/* Bottom overlay */}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="text-[11px] font-bold text-white group-hover:text-primary transition-colors truncate leading-tight">
            ${entry.symbol}
          </div>
          <div className="text-[8px] text-white/50 tabular-nums leading-tight">
            {formatPrice(entry.priceUsd)}
          </div>
        </div>
      </div>
    </Link>
  );
}

/* ─── Main section ─── */

export function TopGainersSection() {
  // Home strip shows 6+6; keep Nest movers small and only enrich missing logos for those rows.
  const { allTokens, loading } = useTokenChanges({ limit: 12, imageEnrichLimit: 6 });

  const gainers = useMemo(
    () => allTokens.filter((t) => t.change24h > 0).slice(0, 6),
    [allTokens]
  );

  const losers = useMemo(
    () => [...allTokens.filter((t) => t.change24h < 0)].reverse().slice(0, 6),
    [allTokens]
  );

  if (loading) {
    return (
      <section className="min-w-0 w-full overflow-hidden">
        <div className="flex items-center gap-3 mb-2">
          <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider">
            Top Gainers & Losers
          </h2>
          <span className="text-[10px] text-muted-foreground/40">24H</span>
        </div>
        <div className="flex gap-2 overflow-hidden">
          {Array.from({ length: 10 }).map((_, i) => (
            <div
              key={i}
              className="flex-shrink-0 w-[100px] sm:w-[110px] aspect-square animate-pulse rounded-lg bg-white/[0.03]"
            />
          ))}
        </div>
      </section>
    );
  }

  if (gainers.length === 0 && losers.length === 0) return null;

  return (
    <section className="min-w-0 w-full overflow-hidden">
      <div className="flex items-center gap-3 mb-2">
        <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider">
          Top Gainers & Losers
        </h2>
        <span className="text-[10px] text-muted-foreground/40">24H</span>
        <Link
          href="/gainers-losers"
          className="text-[10px] text-muted-foreground hover:text-foreground transition-colors ml-auto"
        >
          View all →
        </Link>
      </div>
      <div className="flex min-w-0 gap-2 overflow-x-auto py-6 -my-5 px-2 -mx-2 scrollbar-none">
        {gainers.map((g, i) => (
          <div key={g.assetId} className="flex-shrink-0 w-[100px] sm:w-[110px]">
            <TokenCard entry={g} rank={i + 1} />
          </div>
        ))}
        {gainers.length > 0 && losers.length > 0 && (
          <div className="flex-shrink-0 flex items-center px-1">
            <div className="h-10 w-px bg-border/40" />
          </div>
        )}
        {losers.map((g, i) => (
          <div key={g.assetId} className="flex-shrink-0 w-[100px] sm:w-[110px]">
            <TokenCard entry={g} rank={i + 1} />
          </div>
        ))}
      </div>
    </section>
  );
}

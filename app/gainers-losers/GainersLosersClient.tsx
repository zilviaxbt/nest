"use client";

import { useMemo, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useTokenChanges, type TokenChangeEntry } from "@/lib/hooks/useTokenChanges";

/* ─── Helpers ─── */

function TokenImg({ name, url, size = 40 }: { name: string; url?: string | null; size?: number }) {
  const [err, setErr] = useState(false);
  const letter = (name.slice(0, 1) || "?").toUpperCase();
  const hue = (name.charCodeAt(0) * 17) % 360;
  if (url && !err) {
    return (
      <Image
        src={url} alt={name} width={size} height={size} unoptimized
        className="rounded-full object-cover shrink-0"
        style={{ width: size, height: size }}
        onError={() => setErr(true)}
      />
    );
  }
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
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1000) return "$" + n.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (n >= 1) return "$" + n.toFixed(2);
  if (n >= 0.0001) return "$" + n.toFixed(4);
  if (n > 0) return "$" + n.toFixed(6);
  return "—";
}

/* ─── Card (image-fill style) ─── */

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
            <TokenImg name={entry.symbol} url={null} size={64} />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-transparent" />

        {/* Change pill */}
        <div className="absolute top-1.5 right-1.5">
          <span
            className={`text-[7px] font-semibold px-1 py-[1px] rounded-full backdrop-blur ${
              isGainer
                ? "bg-emerald-500/20 text-emerald-300"
                : "bg-red-500/20 text-red-300"
            }`}
          >
            {formatPct(entry.change24h)}
          </span>
        </div>

        {/* Bottom overlay */}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="text-[11px] font-bold text-white group-hover:text-primary transition-colors truncate">
            {entry.symbol}
          </div>
        </div>
      </div>

      {/* Bottom data */}
      <div className="px-1.5 py-1 space-y-0.5">
        <div className="grid grid-cols-2 gap-x-1.5">
          <div>
            <div className="text-[6px] text-muted-foreground/40 uppercase tracking-wider">Price</div>
            <div className="text-[9px] font-medium tabular-nums text-foreground/90">
              {formatPrice(entry.priceUsd)}
            </div>
          </div>
          <div className="text-right">
            <div className="text-[6px] text-muted-foreground/40 uppercase tracking-wider">24H</div>
            <div className={`text-[9px] font-bold tabular-nums ${isGainer ? "text-green-400" : "text-red-400"}`}>
              {formatPct(entry.change24h)}
            </div>
          </div>
        </div>
      </div>
    </Link>
  );
}

/* ─── Main Component ─── */

export default function GainersLosersClient() {
  const { allTokens, loading } = useTokenChanges();

  const gainers = useMemo(
    () => allTokens.filter((t) => t.change24h > 0),
    [allTokens]
  );

  const losers = useMemo(
    () => [...allTokens.filter((t) => t.change24h < 0)].reverse(),
    [allTokens]
  );

  // Combined: gainers first (highest to lowest), then losers (most negative to least)
  const allSorted = useMemo(() => [...gainers, ...losers], [gainers, losers]);

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="rounded-md border border-white/[0.06] bg-white/[0.02] px-2.5 py-3 animate-pulse h-12" />
          ))}
        </div>
        <div className="flex gap-2">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="flex-shrink-0 w-[120px] aspect-[3/4] animate-pulse rounded-xl bg-white/[0.03]" />
          ))}
        </div>
        <div className="space-y-0">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="h-12 animate-pulse border-b border-border bg-muted/10" />
          ))}
        </div>
      </div>
    );
  }

  if (allSorted.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-card px-6 py-8 text-center space-y-3">
        <div className="text-2xl">📊</div>
        <p className="font-medium text-foreground">No price change data available</p>
        <p className="text-xs text-muted-foreground">Check back shortly — data refreshes every few minutes.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ─── Gainers — horizontal scroll row ─── */}
      {gainers.length > 0 && (
        <section>
          <div className="flex items-center gap-2 mb-2">
            <h2 className="text-sm font-bold text-foreground uppercase tracking-wider">Gainers</h2>
            <span className="text-[9px] text-emerald-400/60">{gainers.length} up</span>
            <span className="text-[9px] text-muted-foreground/30">·</span>
            <span className="text-[9px] text-red-400/60">{losers.length} down</span>
            <span className="text-[9px] text-muted-foreground/30">·</span>
            <span className="text-[9px] text-muted-foreground/40">{allSorted.length} total</span>
          </div>
          <div className="flex gap-2 overflow-x-auto py-6 -my-5 px-2 -mx-2 scrollbar-none">
            {gainers.map((entry, i) => (
              <div key={entry.assetId} className="flex-shrink-0 w-[120px] sm:w-[130px]">
                <TokenCard entry={entry} rank={i + 1} />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ─── Losers — horizontal scroll row ─── */}
      {losers.length > 0 && (
        <section>
          <div className="flex items-center gap-2 mb-2">
            <h2 className="text-sm font-bold text-foreground uppercase tracking-wider">Losers</h2>
            <span className="text-[9px] text-muted-foreground/40">{losers.length} tokens down</span>
          </div>
          <div className="flex gap-2 overflow-x-auto py-6 -my-5 px-2 -mx-2 scrollbar-none">
            {losers.map((entry, i) => (
              <div key={entry.assetId} className="flex-shrink-0 w-[120px] sm:w-[130px]">
                <TokenCard entry={entry} rank={i + 1} />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ─── Full data table ─── */}
      <section>
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-sm font-bold text-foreground uppercase tracking-wider">All Tokens</h2>
          <span className="text-[10px] text-muted-foreground/40 tabular-nums">{allSorted.length} tokens</span>
        </div>
        <div className="overflow-x-auto rounded border border-border bg-card">
          <table className="screener-table w-full text-[11px]">
            <thead>
              <tr className="border-b border-border">
                <th className="w-8 px-2 py-1.5 text-left text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">#</th>
                <th className="px-2 py-1.5 text-left text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Token</th>
                <th className="px-2 py-1.5 text-right text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Price</th>
                <th className="px-2 py-1.5 text-right text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">%24H</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {allSorted.map((entry, idx) => {
                const isGainer = entry.change24h > 0;
                return (
                  <tr key={entry.assetId} className="group">
                    <td className="px-2 py-1 text-muted-foreground/50 tabular-nums whitespace-nowrap">{idx + 1}</td>
                    <td className="px-2 py-1 whitespace-nowrap">
                      <Link
                        href={`/pair/${entry.poolAddress}`}
                        className="group/pair flex items-center gap-1.5 text-foreground transition-colors"
                      >
                        <TokenImg name={entry.symbol} url={entry.img} size={20} />
                        <span className="pair-label transition-colors">{entry.symbol}</span>
                      </Link>
                    </td>
                    <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                      <span className={entry.priceUsd != null ? "text-foreground" : "text-muted-foreground/50"}>
                        {formatPrice(entry.priceUsd)}
                      </span>
                    </td>
                    <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                      <span className={isGainer ? "text-green-400" : entry.change24h < 0 ? "text-red-400" : "text-muted-foreground"}>
                        {formatPct(entry.change24h)}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

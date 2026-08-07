"use client";

/**
 * Gainers & Losers — Wave 1 MARKETS CORE surface (docs/AURORA.md).
 * Structure unchanged (card strips + full table); the skin/organs adopt the
 * grammar: tokens only, deltas through lib/market-format's ladder, mono
 * numerics via .num, --row-h rows inheriting the PairTable organism's
 * .pair-table/.screener-table CSS, em-dash placeholders, no hover transforms
 * or glows, static (non-pulsing) layout skeletons.
 */

import { useMemo, useState } from "react";
import type { CSSProperties, MouseEvent as ReactMouseEvent } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTokenChanges, type TokenChangeEntry } from "@/lib/hooks/useTokenChanges";
import {
  EM_DASH,
  formatUsdPriceShort,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";
import { deltaCell, formatDelta } from "@/lib/market-format";
import { useEffectiveTableDensity } from "@/lib/hooks/useDensity";

/* ─── Helpers ─── */

function TokenImg({ name, url, size = 40 }: { name: string; url?: string | null; size?: number }) {
  const [err, setErr] = useState(false);
  const letter = tokenAvatarLetter(name);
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
  // Market object: round, tinted by the clamped per-token identity var.
  return (
    <span
      className="inline-flex items-center justify-center rounded-full bg-token-accent/20 font-bold text-token-accent shrink-0"
      style={{ width: size, height: size, fontSize: size * 0.35, "--token-accent": tokenAccentTriple(name) } as CSSProperties}
    >
      {letter}
    </span>
  );
}

/* ─── Card (image-fill style) ─── */

function TokenCard({ entry, rank }: { entry: TokenChangeEntry; rank: number }) {
  const isGainer = entry.change24h > 0;
  const deltaText = formatDelta(entry.change24h);
  const deltaTone = isGainer
    ? "bg-positive/[0.12] text-positive-text"
    : entry.change24h < 0
      ? "bg-negative/[0.12] text-negative-text"
      : "bg-muted/40 text-muted-foreground";

  return (
    <Link
      href={`/pair/${entry.poolAddress}`}
      className="group relative flex flex-col overflow-hidden rounded-lg border border-border bg-card transition-colors duration-150 hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {/* Rank badge */}
      <div className="num absolute left-1.5 top-1.5 z-10 flex h-4 w-4 items-center justify-center rounded-full bg-background/70 text-[8px] font-bold text-foreground/70">
        {rank}
      </div>

      {/* Token image hero */}
      <div className="relative aspect-[1/1] w-full overflow-hidden bg-background/40">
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
        <div className="absolute inset-0 bg-gradient-to-t from-background/80 via-background/10 to-transparent" />

        {/* Change pill — sign + color, always double-encoded */}
        <div className="absolute right-1.5 top-1.5">
          <span className={`num rounded-full px-1 py-[1px] text-[8px] font-semibold ${deltaTone}`}>
            {deltaText}
          </span>
        </div>

        {/* Bottom overlay */}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="truncate text-[11px] font-bold text-foreground transition-colors group-hover:text-primary">
            {entry.symbol}
          </div>
        </div>
      </div>

      {/* Bottom data */}
      <div className="space-y-0.5 px-1.5 py-1">
        <div className="grid grid-cols-2 gap-x-1.5">
          <div>
            <div className="font-mono text-[7px] uppercase tracking-[0.1em] text-muted-foreground/50">Price</div>
            <div className="num text-[9px] font-medium text-foreground/90">
              {entry.priceUsd != null ? formatUsdPriceShort(entry.priceUsd) : <span className="text-muted-foreground/50">{EM_DASH}</span>}
            </div>
          </div>
          <div className="text-right">
            <div className="font-mono text-[7px] uppercase tracking-[0.1em] text-muted-foreground/50">24H</div>
            <div className={`num text-[9px] font-bold ${isGainer ? "text-positive-text" : entry.change24h < 0 ? "text-negative-text" : "text-muted-foreground"}`}>
              {deltaText}
            </div>
          </div>
        </div>
      </div>
    </Link>
  );
}

/* ─── Main Component ─── */

export default function GainersLosersClient() {
  const router = useRouter();
  const { allTokens, loading } = useTokenChanges();
  const density = useEffectiveTableDensity();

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
    // Geometry-matched skeletons (two-step opacity breathe, no shimmer, no
    // pulse); table rows ride var(--row-h) so the swap-in never jumps.
    // Numbers never skeleton — they land as em dashes.
    return (
      <div className="space-y-6">
        <div className="flex gap-2 overflow-hidden">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="skeleton aspect-[3/4] w-[120px] flex-shrink-0 rounded-lg" />
          ))}
        </div>
        <div className="space-y-1">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="skeleton h-[var(--row-h)] rounded" />
          ))}
        </div>
      </div>
    );
  }

  if (allSorted.length === 0) {
    return (
      <div className="space-y-3 rounded border border-border bg-card px-6 py-8 text-center">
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
          <div className="mb-2 flex items-center gap-2">
            <h2 className="terminal-title text-foreground">Gainers</h2>
            <span className="num text-[9px] text-positive-text/70">{gainers.length} up</span>
            <span className="text-[9px] text-muted-foreground/30">·</span>
            <span className="num text-[9px] text-negative-text/70">{losers.length} down</span>
            <span className="text-[9px] text-muted-foreground/30">·</span>
            <span className="num text-[9px] text-muted-foreground/40">{allSorted.length} total</span>
          </div>
          <div className="scrollbar-none -mx-2 flex gap-2 overflow-x-auto px-2 py-1">
            {gainers.map((entry, i) => (
              <div key={entry.assetId} className="w-[120px] flex-shrink-0 sm:w-[130px]">
                <TokenCard entry={entry} rank={i + 1} />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ─── Losers — horizontal scroll row ─── */}
      {losers.length > 0 && (
        <section>
          <div className="mb-2 flex items-center gap-2">
            <h2 className="terminal-title text-foreground">Losers</h2>
            <span className="num text-[9px] text-muted-foreground/40">{losers.length} tokens down</span>
          </div>
          <div className="scrollbar-none -mx-2 flex gap-2 overflow-x-auto px-2 py-1">
            {losers.map((entry, i) => (
              <div key={entry.assetId} className="w-[120px] flex-shrink-0 sm:w-[130px]">
                <TokenCard entry={entry} rank={i + 1} />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ─── Full data table — inherits the reference organism grammar ─── */}
      <section>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="terminal-title text-foreground">All Tokens</h2>
          <span className="num text-[10px] text-muted-foreground/40">{allSorted.length} tokens</span>
        </div>
        {/* .screener-table only (not .pair-table): the organism's mobile
            pinned-column widths assume PairTable's #/★/Pair trio; this
            4-column table fits mobile without pinning. */}
        <div className="overflow-x-auto rounded border border-border bg-card">
          <table className="screener-table w-full text-[length:var(--table-fs)]">
            <thead>
              <tr className="border-b border-border">
                <th className="terminal-title h-8 w-8 px-2 text-left align-middle font-medium whitespace-nowrap">#</th>
                <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Token</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Price</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">%24H</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {allSorted.map((entry, idx) => {
                const delta = deltaCell(entry.change24h, { density });
                const href = `/pair/${entry.poolAddress}`;
                const handleRowClick = (e: ReactMouseEvent<HTMLTableRowElement>) => {
                  if (e.defaultPrevented) return;
                  if ((e.target as HTMLElement).closest("a,button")) return;
                  router.push(href);
                };
                return (
                  <tr
                    key={entry.assetId}
                    className={["group h-[var(--row-h)] cursor-pointer", delta.rowEdgeClass]
                      .filter(Boolean)
                      .join(" ")}
                    onClick={handleRowClick}
                  >
                    <td className="num px-2 py-0 whitespace-nowrap text-muted-foreground/50">{idx + 1}</td>
                    <td className="px-2 py-0 whitespace-nowrap">
                      <Link
                        href={href}
                        className="group/pair flex items-center gap-1.5 rounded text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      >
                        <TokenImg name={entry.symbol} url={entry.img} size={20} />
                        <span className="pair-label font-semibold transition-colors">{entry.symbol}</span>
                      </Link>
                    </td>
                    <td className="num px-2 py-0 text-right whitespace-nowrap">
                      {entry.priceUsd != null ? (
                        <span className="text-foreground">{formatUsdPriceShort(entry.priceUsd)}</span>
                      ) : (
                        <span className="text-muted-foreground/50">{EM_DASH}</span>
                      )}
                    </td>
                    <td className="num px-2 py-0 text-right whitespace-nowrap">
                      <span className={delta.className}>{delta.text}</span>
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

"use client";

/**
 * Gainers & Losers — Wave 1 MARKETS CORE surface (docs/AURORA.md), rebuilt
 * 2026-08-21 (owner): the two sides now sit SIDE BY SIDE instead of a long
 * scroll — a fan carousel per side up top (the HotPairsFan organism, stat
 * slot showing market cap), and twin tables below, each with a 1D sparkline
 * column riding the same budgeted Sparkline organism as PairTable/DeFi.
 * Grammar unchanged: tokens only, delta ladder, .num numerics, --row-h rows,
 * em-dash placeholders, visibility-gated sparklines.
 */

import { useMemo } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTokenChanges, type TokenChangeEntry } from "@/lib/hooks/useTokenChanges";
import {
  EM_DASH,
  formatUsdCompact,
  formatUsdPriceShort,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";
import { deltaCell } from "@/lib/market-format";
import { useEffectiveTableDensity } from "@/lib/hooks/useDensity";
import { HotPairsFan, type FanPair } from "@/components/home/HotPairsFan";
import { Sparkline } from "@/components/defi/Sparkline";
import { WhenVisible } from "@/components/home/WhenVisible";
import { useState } from "react";
import type { CSSProperties } from "react";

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

function toFanPair(entry: TokenChangeEntry): FanPair {
  return {
    key: entry.assetId,
    href: `/pair/${entry.poolAddress}`,
    symbol: entry.symbol,
    quote: "",
    image: entry.img,
    volume24h: 0,
    change24h: entry.change24h,
    priceUsd: entry.priceUsd,
    stat: {
      label: "Mkt Cap",
      text: entry.marketCap != null ? formatUsdCompact(entry.marketCap) : EM_DASH,
    },
  };
}

/* ─── Half table (one side) ─── */

function SideTable({
  title,
  entries,
  countNote,
  density,
}: {
  title: string;
  entries: TokenChangeEntry[];
  countNote: string;
  density: ReturnType<typeof useEffectiveTableDensity>;
}) {
  const router = useRouter();
  return (
    <section className="min-w-0">
      <div className="mb-2 flex items-center gap-2">
        <h2 className="terminal-title text-foreground">{title}</h2>
        <span className="num text-[9px] text-muted-foreground/40">{countNote}</span>
      </div>
      <div className="overflow-x-auto rounded border border-border bg-card">
        <table className="screener-table w-full text-[length:var(--table-fs)]">
          <thead>
            <tr className="border-b border-border">
              <th className="terminal-title h-8 w-8 px-2 text-left align-middle font-medium whitespace-nowrap">#</th>
              <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Token</th>
              <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Price</th>
              <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">%24H</th>
              <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Chart</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {entries.map((entry, idx) => {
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
                  {/* 1D sparkline — same budgeted organism as PairTable; gated
                      on visibility so two 50-row tables don't stampede the
                      per-minute candle budget. */}
                  <td className="px-2 py-0">
                    <div className="flex justify-end">
                      <WhenVisible
                        fallback={<span className="block h-5 w-[72px] rounded bg-muted/30" />}
                        minHeight={20}
                      >
                        <Sparkline
                          poolId={entry.poolAddress}
                          positive={
                            entry.change24h > 0 ? true : entry.change24h < 0 ? false : null
                          }
                          width={72}
                          height={20}
                        />
                      </WhenVisible>
                    </div>
                  </td>
                </tr>
              );
            })}
            {entries.length === 0 && (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-[12px] text-muted-foreground">
                  Nothing on this side right now.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/* ─── Main Component ─── */

export default function GainersLosersClient() {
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

  const gainerFan = useMemo(() => gainers.slice(0, 12).map(toFanPair), [gainers]);
  const loserFan = useMemo(() => losers.slice(0, 12).map(toFanPair), [losers]);

  if (loading) {
    // Geometry-matched skeletons (no shimmer, no pulse); numbers land as
    // em dashes, never skeletons.
    return (
      <div className="space-y-6">
        {/* Both fans stack below xl on the loaded page too — occupy both
            slots at the fan's real height or the tables jump on load. */}
        <div className="grid gap-4 xl:grid-cols-2">
          <div className="skeleton h-[400px] rounded-lg" />
          <div className="skeleton h-[400px] rounded-lg" />
        </div>
        <div className="grid gap-4 xl:grid-cols-2">
          {Array.from({ length: 2 }).map((_, c) => (
            <div key={c} className="space-y-1">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="skeleton h-[var(--row-h)] rounded" />
              ))}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (gainers.length === 0 && losers.length === 0) {
    return (
      <div className="space-y-3 rounded border border-border bg-card px-6 py-8 text-center">
        <p className="font-medium text-foreground">No price change data available</p>
        <p className="text-xs text-muted-foreground">Check back shortly — data refreshes every few minutes.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ─── Fans — one per side, side by side on wide screens ─── */}
      <div className="grid gap-4 xl:grid-cols-2">
        {gainerFan.length > 0 && (
          <section className="min-w-0">
            <div className="mb-2 flex items-center gap-2">
              <h2 className="terminal-title text-foreground">Gainers</h2>
              <span className="num text-[9px] text-positive-text/70">{gainers.length} up</span>
            </div>
            <HotPairsFan pairs={gainerFan} />
          </section>
        )}
        {loserFan.length > 0 && (
          <section className="min-w-0">
            <div className="mb-2 flex items-center gap-2">
              <h2 className="terminal-title text-foreground">Losers</h2>
              <span className="num text-[9px] text-negative-text/70">{losers.length} down</span>
            </div>
            <HotPairsFan pairs={loserFan} />
          </section>
        )}
      </div>

      {/* ─── Twin tables — no more scrolling past one to reach the other ─── */}
      <div className="grid gap-4 xl:grid-cols-2">
        <SideTable
          title="Top Gainers"
          entries={gainers.slice(0, 50)}
          countNote={`${gainers.length} up`}
          density={density}
        />
        <SideTable
          title="Top Losers"
          entries={losers.slice(0, 50)}
          countNote={`${losers.length} down`}
          density={density}
        />
      </div>
    </div>
  );
}

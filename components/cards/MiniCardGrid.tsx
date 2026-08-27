"use client";

/**
 * MiniCardGrid — the LaunchCard "mini card" grammar generalized to FanPair,
 * so any deck the fan can show can also render as a compact browse grid
 * (owner ruling 2026-08-26: trending's category sections and the NFT gallery
 * speak mini cards, two rows each).
 *
 * FanPair is deliberately the input: launches, pools, and NFT collections
 * already map into it for HotPairsFan, so a section switches between fan and
 * grid by swapping one component — no second data path to drift.
 *
 * Two rows are GUARANTEED by grid-flow-col grid-rows-2: cards fill downward
 * then flow into new columns, and the overflow scrolls horizontally. That is
 * what "show 2 rows" can honestly mean at every viewport width — a wrap-based
 * grid would show anywhere from 1 to 5 rows depending on the screen.
 *
 * Card grammar inherited from LaunchCard: whole-card link, border-sharpen-only
 * hover (no transforms, no glow), rank badge, square art hero with the
 * letter-avatar fallback on the token identity var, bottom scrim with $NAME,
 * status pill, mono stat grid. Foot slots come from FanPair.foot when present
 * (the NFT deck's Floor/Vol/Sales/Holders) and default to Price/Mcap/Vol/24h.
 */

import Link from "next/link";
import Image from "next/image";
import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { FanPair } from "@/components/home/HotPairsFan";
import {
  formatPercentCompact,
  formatUsdCompact,
  formatUsdPriceShort,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";

/** Square art hero with the letter-avatar fallback (LaunchCard's pattern). */
function MiniArt({ image, symbol }: { image: string | null; symbol: string }) {
  const [err, setErr] = useState(false);
  if (image && !err) {
    return (
      <Image
        src={image}
        alt={symbol}
        fill
        unoptimized
        className="object-cover"
        onError={() => setErr(true)}
      />
    );
  }
  return (
    <div className="absolute inset-0 flex items-center justify-center">
      <span
        className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-token-accent/20 text-lg font-bold text-token-accent"
        style={{ "--token-accent": tokenAccentTriple(symbol) } as CSSProperties}
      >
        {tokenAvatarLetter(symbol)}
      </span>
    </div>
  );
}

/**
 * Which stats a mini card shows, as pure data (exported for tests — the NFT
 * mapping relies on this split). A foot override renders as a 2×2 grid of its
 * four slots and suppresses the vol/24h line, whose numbers a non-DEX deck
 * does not have; the default is Price/Mcap over that line.
 */
export function miniCardSlots(pair: FanPair): {
  top: [string, string][];
  bottom: [string, string][];
  showsVolLine: boolean;
} {
  if (pair.foot) {
    return {
      top: pair.foot.slice(0, 2),
      bottom: pair.foot.slice(2, 4),
      showsVolLine: false,
    };
  }
  return {
    top: [
      ["Price", pair.priceUsd != null ? formatUsdPriceShort(pair.priceUsd) : "—"],
      ["Mcap", pair.marketCap != null ? formatUsdCompact(pair.marketCap) : "—"],
    ],
    bottom: [],
    showsVolLine: true,
  };
}

function MiniCard({
  pair,
  rank,
  onOpen,
}: {
  pair: FanPair;
  rank: number;
  /** Set, the card is a button opening in place (the NFT popup) — no navigation. */
  onOpen?: (pair: FanPair) => void;
}) {
  const external = pair.href.startsWith("http");
  const change = pair.change24h;
  const { top: slots, bottom: bottomSlots, showsVolLine } = miniCardSlots(pair);

  const body = (
    <>
      {/* Rank badge */}
      <div className="num absolute left-1.5 top-1.5 z-10 flex h-4 w-4 items-center justify-center rounded-full bg-background/70 text-[8px] font-bold text-foreground/70">
        {rank}
      </div>
      {/* Art hero */}
      <div className="relative aspect-square w-full overflow-hidden bg-background/40">
        <MiniArt image={pair.image} symbol={pair.symbol} />
        <div className="absolute inset-0 bg-gradient-to-t from-background/80 via-background/10 to-transparent" />
        {pair.badge ? (
          <div className="absolute right-1.5 top-1.5">
            <span className={`rounded-full px-1 py-[1px] text-[7px] font-semibold ${pair.badge.tone}`}>
              {pair.badge.text}
            </span>
          </div>
        ) : null}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="truncate text-[11px] font-bold text-foreground transition-colors group-hover:text-primary">
            ${pair.symbol}
          </div>
          {pair.quote ? (
            <div className="num truncate text-[7px] text-muted-foreground/70">/{pair.quote}</div>
          ) : pair.chip ? (
            <div
              className={`truncate font-mono text-[7px] uppercase tracking-[0.08em] ${
                pair.chip.dead ? "text-muted-foreground/40" : "text-primary/80"
              }`}
            >
              {pair.chip.text}
            </div>
          ) : null}
        </div>
      </div>
      {/* Stat grid */}
      <div className="space-y-0.5 px-1.5 py-1">
        <div className="grid grid-cols-2 gap-x-1.5">
          {slots.map(([label, text], i) => (
            <div key={label} className={i === 1 ? "text-right" : undefined}>
              <div className="font-mono text-[6px] uppercase tracking-[0.1em] text-muted-foreground/40">
                {label}
              </div>
              <div className="num text-[9px] font-medium text-foreground/90">{text}</div>
            </div>
          ))}
        </div>
        {!showsVolLine ? (
          <div className="grid grid-cols-2 gap-x-1.5">
            {bottomSlots.map(([label, text], i) => (
              <div key={label} className={i === 1 ? "text-right" : undefined}>
                <div className="font-mono text-[6px] uppercase tracking-[0.1em] text-muted-foreground/40">
                  {label}
                </div>
                <div className="num text-[9px] font-medium text-foreground/90">{text}</div>
              </div>
            ))}
          </div>
        ) : (
          <div className="num flex items-center justify-between text-[8px]">
            <span className="text-muted-foreground/60">{formatUsdCompact(pair.volume24h)} vol</span>
            {change != null && (
              <span
                className={`font-semibold ${
                  change > 0
                    ? "text-positive-text"
                    : change < 0
                      ? "text-negative-text"
                      : "text-muted-foreground"
                }`}
              >
                {formatPercentCompact(change, { decimals: 1 })}
              </span>
            )}
          </div>
        )}
      </div>
    </>
  );

  const cardClass =
    "group relative flex w-[100px] flex-col overflow-hidden rounded-lg border border-border bg-card transition-colors duration-300 hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:w-[110px]";

  // Launch hrefs can be external pad pages; pools/NFTs are internal routes.
  // An onOpen host owns the click entirely — the card becomes a button.
  return onOpen ? (
    <button type="button" onClick={() => onOpen(pair)} className={`${cardClass} text-left`}>
      {body}
    </button>
  ) : external ? (
    <a href={pair.href} target="_blank" rel="noopener noreferrer" className={cardClass}>
      {body}
    </a>
  ) : (
    <Link href={pair.href} className={cardClass}>
      {body}
    </Link>
  );
}

export function MiniCardGrid({
  pairs,
  rows = 2,
  ariaLabel,
  emptyState = null,
  onOpen,
}: {
  pairs: FanPair[];
  /** Guaranteed row count; cards flow into columns and scroll sideways. */
  rows?: number;
  ariaLabel?: string;
  /** Rendered instead of the grid when there is nothing to show. */
  emptyState?: ReactNode;
  /** Set, cards open in place (the NFT popup) instead of navigating. */
  onOpen?: (pair: FanPair) => void;
}) {
  if (pairs.length === 0) return <>{emptyState}</>;
  return (
    <div
      aria-label={ariaLabel}
      className="grid grid-flow-col gap-2 overflow-x-auto pb-1 scrollbar-none"
      style={{ gridTemplateRows: `repeat(${Math.max(1, rows)}, auto)` }}
    >
      {pairs.map((pair, i) => (
        <MiniCard key={pair.key} pair={pair} rank={i + 1} onOpen={onOpen} />
      ))}
    </div>
  );
}

"use client";

import { useState, type CSSProperties } from "react";
import Image from "next/image";
import Link from "next/link";
import { tokenAccentTriple, tokenAvatarLetter } from "@/lib/format";
import { deltaCell } from "@/lib/market-format";

/**
 * One print on The Tape (docs/AURORA.md → "Data-viz rules" → THE TAPE).
 *
 * A print is [16px round avatar · mono SYMBOL · $val · signed Δ] whose WIDTH
 * is the trade's size — sqrt(usd) mapped to 72–200px by the builder in
 * TrendingBanner. Tape density IS market loudness; nothing here decorates.
 */
export interface TapePrint {
  key: string;
  /** Display symbol, "$" stripped by the formatters downstream. */
  symbol: string;
  assetId: string | null;
  imageUrl: string | null;
  /** Pair route; null renders a non-navigating block. */
  href: string | null;
  /** Formatted $ value (trade size, or 24h volume for trending fallback). */
  usdText: string;
  /** 24h percent change for the base token; null renders the em dash. */
  delta: number | null;
  /** sqrt-of-size width, already capped 72–200 (whale-starvation cap). */
  widthPx: number;
  /** $50k+ print — carries the token's clamped accent as its heat edge. */
  whale: boolean;
  /** Dust print — narrow and muted. */
  dust: boolean;
  /** Trending mode only: 1-based leaderboard rank (owner ruling 2026-08-26 —
   * numbered 1–10, the top three wearing the gold halo). Trade prints are a
   * stream, not a ranking, and leave this unset. */
  rank?: number;
}

/** 16px market object: round avatar with the token-accent letter fallback. */
function TapeTokenIcon({ symbol, imageUrl }: { symbol: string; imageUrl: string | null }) {
  const [err, setErr] = useState(false);

  if (imageUrl && !err) {
    return (
      <Image
        src={imageUrl}
        alt=""
        width={16}
        height={16}
        className="h-4 w-4 shrink-0 rounded-full object-cover"
        onError={() => setErr(true)}
        unoptimized
      />
    );
  }

  return (
    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-token-accent/[0.16] font-mono text-[7px] font-bold text-token-accent">
      {tokenAvatarLetter(symbol)}
    </span>
  );
}

/**
 * A single tape block. Lives inside the aria-hidden marquee, so links are
 * pulled out of the tab order (the sr-only summary carries the content).
 *
 * The whale heat edge is the sanctioned inset-2px gesture in the token's
 * clamped accent (tokenAccentTriple — S ≤ 70, L 45–62), set as an inline
 * box-shadow, never a shadow-* utility.
 */
export function TapeBlock({ print }: { print: TapePrint }) {
  // Tape blocks are not table rows, but D5's collapsed ladder is the right
  // register at this size: text color + sign only, no chip chrome.
  const cell = deltaCell(print.delta, { density: "pit" });

  const podium = print.rank != null && print.rank <= 3;

  const style: CSSProperties = {
    width: `${print.widthPx}px`,
    ["--token-accent" as string]: tokenAccentTriple(print.symbol),
    // The podium halo is the fan's focused-card glow at chip scale (the one
    // sanctioned gold glow, inline like the whale edge — never a shadow-*
    // utility); a whale edge composes in front of it via the comma.
    ...(podium || print.whale
      ? {
          boxShadow: [
            ...(print.whale ? ["inset 2px 0 0 hsl(var(--token-accent))"] : []),
            ...(podium
              ? ["0 0 10px 0 hsl(var(--gold) / 0.30)", "0 0 24px 3px hsl(var(--gold) / 0.10)"]
              : []),
          ].join(", "),
        }
      : null),
  };

  const className = `flex h-6 shrink-0 items-center gap-1.5 overflow-hidden rounded px-2 transition-colors duration-150 border ${
    podium
      ? "border-gold/70 bg-card/60"
      : print.dust
        ? "border-border/40 bg-card/40"
        : "border-border/60 bg-card/60"
  } hover:border-foreground/25 hover:bg-primary/[0.06]`;

  const title = `${print.symbol} ${print.usdText} ${cell.text}`;

  const inner = (
    <>
      {print.rank != null ? (
        <span
          className={`num shrink-0 text-[9px] font-bold leading-none ${
            podium ? "text-gold" : "text-muted-foreground/70"
          }`}
        >
          {print.rank}
        </span>
      ) : null}
      <TapeTokenIcon symbol={print.symbol} imageUrl={print.imageUrl} />
      <span
        className={`whitespace-nowrap font-mono text-[11px] font-semibold ${
          print.dust ? "text-muted-foreground" : "text-foreground/90"
        }`}
      >
        {print.symbol}
      </span>
      <span
        className={`num whitespace-nowrap text-[10px] ${
          print.dust ? "text-muted-foreground/70" : "text-muted-foreground"
        }`}
      >
        {print.usdText}
      </span>
      <span className={`num whitespace-nowrap text-[10px] ${cell.className}`}>
        {cell.text}
      </span>
    </>
  );

  if (print.href) {
    return (
      <Link href={print.href} tabIndex={-1} title={title} style={style} className={className}>
        {inner}
      </Link>
    );
  }
  return (
    <span title={title} style={style} className={className}>
      {inner}
    </span>
  );
}

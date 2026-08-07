"use client";

import Link from "next/link";
import { TapeStrip, useTapePrints } from "./TapeStrip";
import { TapeTelemetry } from "./TapeTelemetry";

/**
 * THE TAPE v1 — the honest ticker-tape (docs/AURORA.md → "New features" P0
 * Tape item, "Data-viz rules" → THE TAPE, "Motion table" → The Tape marquee).
 *
 * This is the APP SHELL's rail. The organism itself — print building, the
 * width/whale/dust laws, the marquee, the em-dash placeholder branch — lives
 * in TapeStrip and is shared verbatim with the landing's StatusRail (Wave 6:
 * "landing and app share the literal Tape component").
 *
 * Placement (Wave 5 — the shell owns this): the spec's full-bleed h-8 rail
 * ABOVE the header, mounted by AppShell on MARKETS + INTEL routes only
 * (lib/nav-zones); hidden on mobile portrait via the max-sm:portrait
 * variant — the palette and bottom bar carry mobile discovery.
 */
export function TrendingBanner() {
  const feed = useTapePrints();
  const capHref = feed.mode === "trades" ? "/live-feed" : "/trending";
  const capLabel = feed.mode === "trending" ? "Trending" : "Tape";

  return (
    <div className="relative overflow-hidden border-b border-border/60 bg-sidebar max-sm:portrait:hidden">
      <p className="sr-only">{feed.summary}</p>

      <div className="flex h-8 items-center gap-2 px-3">
        <Link
          href={capHref}
          className="group shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <span className="font-mono text-[10px] font-bold uppercase tracking-widest text-primary transition-colors group-hover:text-primary/80">
            {capLabel}
          </span>
        </Link>

        <div aria-hidden className="h-3.5 w-px shrink-0 bg-border/40" />

        <TapeStrip feed={feed} className="flex-1" />

        <TapeTelemetry blockHeight={feed.blockHeight} lastPrintMs={feed.lastPrintMs} />

        {/* DEX Boost CTA — the gradient identity is sanctioned (marketing),
            restyled to grammar: token stops (heat → gold), tokenized ink,
            sentence case (uppercase never on buttons), focus ring. h-6, so
            it sits inside the spec's h-8 rail like every other block. */}
        <Link
          href="/dex-boost"
          className="flex h-6 shrink-0 items-center gap-1.5 rounded bg-gradient-to-r from-heat to-gold px-3 text-[10px] font-semibold text-background transition-[filter] duration-150 hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
          </svg>
          <span>DEX Boost</span>
        </Link>
      </div>
    </div>
  );
}

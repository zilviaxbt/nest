"use client";

/**
 * LaunchCardStrip — the home screener's Launchpads strip PRESENTATION,
 * extracted from components/home/NewLaunchesSection so pages that already
 * hold launch data (app/launchpads) can render the identical strip without
 * mounting a second /api/launches poller. NewLaunchesSection remains the
 * data wrapper for /screener and renders this verbatim.
 *
 * The strip's behavior is unchanged from the extraction source: LaunchCard
 * at w-[100px] sm:w-[110px] in a horizontal scroll row, with the walking
 * gold highlight — one step right every ADVANCE_MS (the fan's cadence, owner
 * ruling 2026-08-26), holding while a card is hovered and skipping hidden
 * tabs.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Launch } from "@/lib/types";
import type { TokenImgInfo } from "@/lib/token-image-cache";
import { LaunchCard } from "@/components/launches/LaunchCard";
import { launchAssetId } from "@/components/launches/launch-helpers";
import { padChipForLaunch } from "@/components/launches/launchpad-registry";
import type { LaunchpadInfo } from "@/components/launches/launchpad-registry";

/** HotPairsFan's ADVANCE_MS — the strips breathe with the fans. */
const HIGHLIGHT_ADVANCE_MS = 5000;

export function LaunchCardStrip({
  launches,
  images,
  pads,
  maxCards = 12,
  fitWidth = false,
}: {
  /** Already-sorted, already-filtered launches — the strip renders, it never re-orders. */
  launches: Launch[];
  images: Record<string, TokenImgInfo>;
  /** Registry rows for provenance chips; omitted = launch-carried pad names only. */
  pads?: readonly LaunchpadInfo[];
  maxCards?: number;
  /**
   * Show only as many WHOLE cards as the strip's width holds, up to maxCards
   * (owner ruling 2026-08-26: a card must never render cut off — the count
   * adapts to the page instead). Off = the original fixed-count sideways
   * scroll the home strip uses.
   */
  fitWidth?: boolean;
}) {
  /** The walking highlight; a hovered card overrides and holds the walk. */
  const [focusIdx, setFocusIdx] = useState(0);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  // Whole cards that fit the measured row. The row's own clientWidth is in
  // the element's coordinate space, so this stays correct under the phone
  // zoom that makes 100vw/innerWidth lie (see --screen-w in globals.css).
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [fit, setFit] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!fitWidth) return;
    const el = rowRef.current;
    if (!el) return;
    const sync = () => {
      // Tailwind's sm: gate on the card width — matchMedia sees the same
      // (unzoomed) viewport the breakpoint does, so the two agree.
      const cardW = window.matchMedia("(min-width: 640px)").matches ? 110 : 100;
      const gap = 8; // gap-2
      const pad = 16; // px-2 both sides (the -mx-2 bleed)
      const usable = el.clientWidth - pad;
      setFit(Math.max(1, Math.floor((usable + gap) / (cardW + gap))));
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitWidth]);

  // Until the first measurement lands, render nothing extra: 1 card can never
  // overflow, and the real count arrives before paint via useLayoutEffect.
  const shownCount = fitWidth ? Math.min(maxCards, fit ?? 1) : maxCards;

  const cardCount = Math.min(shownCount, launches.length);
  useEffect(() => {
    if (cardCount <= 1 || hoverIdx != null) return;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      setFocusIdx((f) => (f + 1) % cardCount);
    }, HIGHLIGHT_ADVANCE_MS);
    return () => window.clearInterval(id);
  }, [cardCount, hoverIdx]);

  if (launches.length === 0) return null;

  return (
    <div
      ref={rowRef}
      className={`flex min-w-0 gap-2 py-6 -my-5 px-2 -mx-2 ${
        fitWidth ? "overflow-hidden" : "overflow-x-auto scrollbar-none"
      }`}
    >
      {launches.slice(0, shownCount).map((launch, i) => (
        <div
          key={launchAssetId(launch) ?? launch.vault_address ?? i}
          className="flex-shrink-0 w-[100px] sm:w-[110px]"
          onMouseEnter={() => setHoverIdx(i)}
          onMouseLeave={() => setHoverIdx((h) => (h === i ? null : h))}
        >
          <LaunchCard
            launch={launch}
            images={images}
            rank={i + 1}
            pad={padChipForLaunch(launch, pads)}
            highlighted={hoverIdx != null ? hoverIdx === i : focusIdx === i}
          />
        </div>
      ))}
    </div>
  );
}

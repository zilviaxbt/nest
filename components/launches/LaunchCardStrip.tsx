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

import { useEffect, useState } from "react";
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
}: {
  /** Already-sorted, already-filtered launches — the strip renders, it never re-orders. */
  launches: Launch[];
  images: Record<string, TokenImgInfo>;
  /** Registry rows for provenance chips; omitted = launch-carried pad names only. */
  pads?: readonly LaunchpadInfo[];
  maxCards?: number;
}) {
  /** The walking highlight; a hovered card overrides and holds the walk. */
  const [focusIdx, setFocusIdx] = useState(0);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const cardCount = Math.min(maxCards, launches.length);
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
    <div className="flex min-w-0 gap-2 overflow-x-auto py-6 -my-5 px-2 -mx-2 scrollbar-none">
      {launches.slice(0, maxCards).map((launch, i) => (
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

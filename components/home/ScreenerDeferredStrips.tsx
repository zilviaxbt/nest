"use client";

import dynamic from "next/dynamic";
import { WhenVisible } from "@/components/home/WhenVisible";
import {
  CardStripFallback,
  SwapPanelFallback,
} from "@/components/home/ScreenerSectionFallbacks";

const NewLaunchesSection = dynamic(
  () => import("@/components/home/NewLaunchesSection").then((m) => m.NewLaunchesSection),
  { ssr: false, loading: () => <CardStripFallback /> },
);

const HotPairsSection = dynamic(
  () => import("@/components/home/HotPairsSection").then((m) => m.HotPairsSection),
  { ssr: false, loading: () => <CardStripFallback /> },
);

const ScreenerLiveFeed = dynamic(
  () => import("@/components/home/ScreenerLiveFeed").then((m) => m.ScreenerLiveFeed),
  { ssr: false, loading: () => <CardStripFallback /> },
);

const LazySwapClient = dynamic(
  () => import("@/components/home/LazySwapClient").then((m) => m.LazySwapClient),
  { ssr: false, loading: () => <SwapPanelFallback /> },
);

/** Launches / hot pairs / gainers / swap — code-split and viewport-gated. */
export function ScreenerDeferredStrips() {
  return (
    <div className="flex flex-col gap-4 xl:flex-row xl:items-start">
      <div className="min-w-0 flex-1 space-y-4 overflow-hidden">
        {/* Hottest pairs above Launchpads — owner ruling 2026-08-26. */}
        <WhenVisible fallback={<CardStripFallback />} rootMargin="280px 0px">
          <HotPairsSection />
        </WhenVisible>
        <WhenVisible fallback={<CardStripFallback />} rootMargin="280px 0px">
          <NewLaunchesSection />
        </WhenVisible>
        {/* TopGainersSection removed 2026-08-21 (owner call) — the /gainers-losers
            page remains the home of that data; the component file stays for it. */}
      </div>
      <div className="w-full space-y-4 xl:w-[420px] xl:shrink-0">
        <WhenVisible fallback={<SwapPanelFallback />} rootMargin="320px 0px">
          <LazySwapClient />
        </WhenVisible>
        <WhenVisible fallback={<CardStripFallback />} rootMargin="320px 0px">
          <ScreenerLiveFeed />
        </WhenVisible>
      </div>
    </div>
  );
}

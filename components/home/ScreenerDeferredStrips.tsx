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

const TopGainersSection = dynamic(
  () => import("@/components/home/TopGainersSection").then((m) => m.TopGainersSection),
  { ssr: false, loading: () => <CardStripFallback cards={6} width={110} /> },
);

const TopPairsSection = dynamic(
  () => import("@/components/home/TopPairsSection").then((m) => m.TopPairsSection),
  { ssr: false, loading: () => <CardStripFallback /> },
);

const LazySwapClient = dynamic(
  () => import("@/components/home/LazySwapClient").then((m) => m.LazySwapClient),
  { ssr: false, loading: () => <SwapPanelFallback /> },
);

/** Launches / hot pairs / gainers / top pairs / swap — code-split and viewport-gated. */
export function ScreenerDeferredStrips() {
  return (
    <div className="flex flex-col gap-4 xl:flex-row xl:items-start">
      <div className="min-w-0 flex-1 space-y-4 overflow-hidden">
        <WhenVisible fallback={<CardStripFallback />} rootMargin="280px 0px">
          <NewLaunchesSection />
        </WhenVisible>
        <WhenVisible fallback={<CardStripFallback />} rootMargin="280px 0px">
          <HotPairsSection />
        </WhenVisible>
        <WhenVisible
          fallback={<CardStripFallback cards={6} width={110} />}
          rootMargin="280px 0px"
        >
          <TopGainersSection />
        </WhenVisible>
        {/* Compact top-10 by market cap — reuses the shared pools cache, so this
            strip costs no extra /api/pools request. */}
        <WhenVisible fallback={<CardStripFallback />} rootMargin="280px 0px">
          <TopPairsSection />
        </WhenVisible>
      </div>
      <div className="w-full xl:w-[420px] xl:shrink-0">
        <WhenVisible fallback={<SwapPanelFallback />} rootMargin="320px 0px">
          <LazySwapClient />
        </WhenVisible>
      </div>
    </div>
  );
}

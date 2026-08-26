import { Suspense, cache } from "react";
import { ScreenerDataAge } from "@/components/home/ScreenerDataAge";
import { LiveDexSection } from "@/components/home/LiveDexSection";
import { LiveDexSkeleton } from "@/components/home/LiveDexSkeleton";
import { BuildYourNestBanner } from "@/components/home/BuildYourNestBanner";
import { SeedPoolsData } from "@/components/home/SeedPoolsData";
import { ScreenerDeferredStrips } from "@/components/home/ScreenerDeferredStrips";
import { getServices } from "@/blockchain";
import type { Pool } from "@/lib/types";


export const metadata = {
  title: "Nest Screener | Nest",
  description: "Live DEX tokens, new pairs, and hottest markets on Robinhood Chain.",
};

/** One Nest fetch per request — shared by early seed + Live DEX stream. */
const getHomePools = cache(async (): Promise<Pool[]> => {
  try {
    const pools = await getServices().pools.fetchPools({
      limit: 100,
      order: "mcap",
      rollup: true,
    });
    return Array.isArray(pools) ? pools : [];
  } catch {
    return [];
  }
});

/** Streams into the client cache as soon as Nest answers (does not block shell). */
async function EarlyPoolSeed() {
  const pools = await getHomePools();
  if (pools.length === 0) return null;
  return <SeedPoolsData pools={pools} />;
}

async function LiveDexStream() {
  const pools = await getHomePools();
  // EarlyPoolSeed already renders <SeedPoolsData> for this same payload —
  // seeding here too serialized all 100 pools into the RSC stream twice.
  return <LiveDexSection initialPools={pools} limit={100} />;
}

/**
 * Critical path: banner, Live DEX. (The Latest Swaps ticker strip was
 * removed 2026-08-26, owner call — the Live Feed widget's scroll window
 * made it redundant. The data-age tick it carried stays: trust chrome.)
 * Launches / hot pairs / gainers / swap are code-split and viewport-gated.
 */
export default function ScreenerPage() {
  return (
    <div className="page-enter space-y-4">
      <Suspense fallback={null}>
        <EarlyPoolSeed />
      </Suspense>

      <BuildYourNestBanner />

      <div className="flex items-center justify-end">
        <ScreenerDataAge />
      </div>

      <ScreenerDeferredStrips />

      <Suspense fallback={<LiveDexSkeleton />}>
        <LiveDexStream />
      </Suspense>
    </div>
  );
}

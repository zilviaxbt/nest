import { LiveDexSkeleton } from "@/components/home/LiveDexSkeleton";
import { CardStripFallback } from "@/components/home/ScreenerSectionFallbacks";

const dexUrl = process.env.NEXT_PUBLIC_DEX_URL?.replace(/\/$/, "") || "";

/**
 * Shown during client navigations to /screener while the route segment
 * loads. Geometry mirrors the page (header strip, title, banner, strips,
 * table) using the sanctioned .skeleton breathe — no pulse, no shimmer.
 */
export default function ScreenerLoading() {
  return (
    <div className="space-y-4">
      {/* Page-header strip + title ghost */}
      <header>
        <div className="flex h-10 items-center">
          <div className="skeleton h-3 w-40 rounded" />
        </div>
        <div className="skeleton h-6 w-32 rounded" />
      </header>

      {/* Build-your-nest banner ghost */}
      <div className="skeleton h-[88px] w-full rounded" />

      {/* Latest swaps strip ghost */}
      <div className="flex items-center gap-3">
        <div className="skeleton h-3 w-24 rounded" />
        <div className="skeleton h-7 flex-1 rounded" />
      </div>

      <div className="flex flex-col gap-4 xl:flex-row xl:items-start">
        <div className="min-w-0 flex-1 space-y-4 overflow-hidden">
          <CardStripFallback />
          <CardStripFallback />
          <CardStripFallback cards={6} width={110} />
        </div>
        <div className="w-full xl:w-[420px] xl:shrink-0">
          <div className="skeleton h-[420px] w-full rounded-lg" />
        </div>
      </div>

      <LiveDexSkeleton dexUrl={dexUrl} />
    </div>
  );
}

import { LiveDexSkeleton } from "@/components/home/LiveDexSkeleton";
import { CardStripFallback } from "@/components/home/ScreenerSectionFallbacks";

const dexUrl = process.env.NEXT_PUBLIC_DEX_URL?.replace(/\/$/, "") || "";

/** Shown during client navigations to /screener while the route segment loads. */
export default function ScreenerLoading() {
  return (
    <div className="space-y-4">
      <div className="h-14 w-full motion-safe:animate-pulse rounded-lg bg-muted/20" />

      <div className="flex items-center gap-3">
        <div className="h-4 w-24 motion-safe:animate-pulse rounded bg-muted/30" />
        <div className="h-8 flex-1 motion-safe:animate-pulse rounded-md bg-muted/20" />
      </div>

      <div className="flex flex-col gap-4 xl:flex-row xl:items-start">
        <div className="min-w-0 flex-1 space-y-4 overflow-hidden">
          <CardStripFallback />
          <CardStripFallback />
          <CardStripFallback cards={6} width={110} />
        </div>
        <div className="w-full xl:w-[420px] xl:shrink-0">
          <div className="h-[420px] w-full motion-safe:animate-pulse rounded-lg bg-muted/20" />
        </div>
      </div>

      <LiveDexSkeleton dexUrl={dexUrl} />
    </div>
  );
}

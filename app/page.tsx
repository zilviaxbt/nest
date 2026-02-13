import { PairList } from "@/components/pairs/PairList";
import { NewLaunchesSection } from "@/components/home/NewLaunchesSection";
import { ApiStatus } from "@/components/home/ApiStatus";
import { LatestTradeWidget } from "@/components/home/LatestTradeWidget";
import { DexStatsWidget } from "@/components/home/DexStatsWidget";

export default function HomePage() {
  return (
    <div className="space-y-4">
      {/* Compact top bar */}
      <div className="flex items-center gap-3">
        <h1 className="text-xs font-semibold text-foreground uppercase tracking-wider shrink-0">GalaChain Pools</h1>
        <ApiStatus />
        <LatestTradeWidget />
      </div>

      {/* New launches at top */}
      <NewLaunchesSection />

      {/* Main screener table */}
      <section>
        <div className="flex items-center gap-3 mb-2">
          <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider shrink-0">Live on Gala DEX</h2>
          <DexStatsWidget />
        </div>
        <PairList limit={100} showSort />
      </section>
    </div>
  );
}

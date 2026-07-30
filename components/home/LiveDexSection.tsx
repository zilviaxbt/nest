"use client";

import { useMemo } from "react";
import { PairList } from "@/components/pairs/PairList";
import { DexStatsWidget } from "@/components/home/DexStatsWidget";
import { seedPoolsData, usePoolsData } from "@/lib/hooks/usePoolsData";
import type { Pool } from "@/lib/types";

type LiveDexSectionProps = {
  /** SSR-prefetched pools — seeds shared cache and first paint. */
  initialPools?: Pool[];
  limit?: number;
  dexUrl?: string;
};

/**
 * Shared pools cache for the home screener + TVL/Vol widgets.
 */
export function LiveDexSection({
  initialPools,
  limit = 100,
  dexUrl = "",
}: LiveDexSectionProps) {
  if (initialPools?.length) {
    seedPoolsData(initialPools, { notifyListeners: false });
  }

  const { pools, loading, error } = usePoolsData(limit);
  const displayPools = useMemo(
    () => (pools.length > 0 ? pools : initialPools ?? []),
    [pools, initialPools]
  );

  const stats = useMemo(() => {
    let tvl = 0;
    let vol24h = 0;
    for (const p of displayPools) {
      tvl += Number(p.tvl_usd) || 0;
      vol24h += Number(p.volume_24h_usd) || 0;
    }
    return { tvl, vol24h };
  }, [displayPools]);

  return (
    <section id="live-dex-pairs">
      <div className="flex items-center gap-3 mb-2">
        <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider shrink-0">
          Live DEX Tokens
        </h2>
        {dexUrl ? (
          <a
            href={dexUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] text-primary hover:text-primary/80 transition-colors"
          >
            Open DEX ↗
          </a>
        ) : null}
        <DexStatsWidget
          tvl={stats.tvl}
          vol24h={stats.vol24h}
          ready={displayPools.length > 0 || !loading}
        />
      </div>
      <PairList
        limit={limit}
        showSort
        externalPools={displayPools}
        externalLoading={loading && displayPools.length === 0}
        externalError={error}
        lockView="rollup"
      />
    </section>
  );
}

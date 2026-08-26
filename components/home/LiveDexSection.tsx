"use client";

import { useEffect, useMemo, useState } from "react";
import { PairList } from "@/components/pairs/PairList";
import { DexStatsWidget } from "@/components/home/DexStatsWidget";
import { seedPoolsData, usePoolsData } from "@/lib/hooks/usePoolsData";
import type { Pool } from "@/lib/types";

type LiveDexSectionProps = {
  /** SSR-prefetched pools — seeds shared cache and first paint. */
  initialPools?: Pool[];
  limit?: number;
};

/**
 * Shared pools cache for the home screener + TVL/Vol widgets.
 */
export function LiveDexSection({
  initialPools,
  limit = 100,
}: LiveDexSectionProps) {
  if (initialPools?.length) {
    seedPoolsData(initialPools, { notifyListeners: false });
  }

  const { pools, loading, error } = usePoolsData(limit);

  // This section streams in AFTER the shell hydrates, and the shell's own
  // pools subscribers may refresh the shared cache with newer market data
  // in the meantime. Hydration must render exactly the SSR snapshot
  // (initialPools) — switching to the live cache only after mount — or the
  // TVL/volume text mismatches and React regenerates the whole section.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const displayPools = useMemo(() => {
    if (!mounted && initialPools?.length) return initialPools;
    return pools.length > 0 ? pools : initialPools ?? [];
  }, [mounted, pools, initialPools]);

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
      <div className="mb-2 flex items-center gap-3">
        <h2 className="terminal-title shrink-0">Live DEX Tokens</h2>
        {/* "Open DEX" external link removed 2026-08-21 (owner): never route
            swappers off Nest — fees only accrue when they swap here. */}
      </div>
      <PairList
        limit={limit}
        showSort
        showActions
        externalPools={displayPools}
        externalLoading={loading && displayPools.length === 0}
        externalError={error}
        lockView="rollup"
        // TVL / Vol 24h ride the toolbar rail with the sort chips (owner
        // ruling 2026-08-26), where the row count used to sit.
        toolbarEnd={
          <DexStatsWidget
            tvl={stats.tvl}
            vol24h={stats.vol24h}
            ready={displayPools.length > 0 || !loading}
          />
        }
      />
    </section>
  );
}

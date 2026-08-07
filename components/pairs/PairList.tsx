"use client";

import { useEffect, useState, useMemo } from "react";
import { PairTable } from "./PairTable";
import { sortPools, type PoolSortBy } from "@/lib/sort-pools";
import type { Pool } from "@/lib/types";

type ViewMode = "rollup" | "pools";

type PairListProps = {
  limit?: number;
  token0?: string;
  token1?: string;
  showSort?: boolean;
  displayLimit?: number;
  /** Denser table for embedded previews — see PairTable's `compact`. */
  compact?: boolean;
  /** Default screener view — rollup shows one row per token. */
  defaultView?: ViewMode;
  /** Hide the tokens/pools toggle (e.g. on dedicated pairs page). */
  showViewToggle?: boolean;
  /** Shared pools from a parent fetch (skips internal /api/pools). */
  externalPools?: Pool[];
  externalLoading?: boolean;
  externalError?: string | null;
  /** When set with externalPools, view toggle is hidden and view stays locked. */
  lockView?: ViewMode;
};

const SORT_OPTIONS: { key: PoolSortBy; label: string }[] = [
  { key: "mcap", label: "Mkt Cap" },
  { key: "tvl", label: "TVL" },
  { key: "volume", label: "Vol 24h" },
  { key: "apr", label: "APR" },
  { key: "reserves", label: "Reserves" },
  { key: "recent", label: "Recent" },
];

export function PairList({
  limit = 20,
  token0,
  token1,
  showSort = false,
  displayLimit,
  compact = false,
  defaultView = "rollup",
  showViewToggle = true,
  externalPools,
  externalLoading,
  externalError,
  lockView,
}: PairListProps) {
  const [pools, setPools] = useState<Pool[]>(externalPools ?? []);
  const [loading, setLoading] = useState(externalPools == null);
  const [error, setError] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<PoolSortBy>("mcap");
  const [viewMode, setViewMode] = useState<ViewMode>(lockView ?? defaultView);
  const useExternal = externalPools != null;

  useEffect(() => {
    if (useExternal) {
      setPools(externalPools ?? []);
      setLoading(Boolean(externalLoading));
      setError(externalError ?? null);
      return;
    }
    setLoading(true);
    setError(null);
    const params = new URLSearchParams();
    params.set("limit", String(limit));
    params.set("view", viewMode);
    if (token0) params.set("token0", token0);
    if (token1) params.set("token1", token1);
    fetch(`/api/pools?${params}`)
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok) {
          throw new Error((data as { error?: string })?.error ?? r.statusText);
        }
        return Array.isArray(data) ? data : [];
      })
      .then(setPools)
      .catch((e) => setError(e instanceof Error ? e.message : "Failed to load"))
      .finally(() => setLoading(false));
  }, [limit, token0, token1, viewMode, useExternal, externalPools, externalLoading, externalError]);

  const sortedPools = useMemo(() => {
    const sorted = sortPools(pools, sortBy);
    return displayLimit != null ? sorted.slice(0, displayLimit) : sorted;
  }, [pools, sortBy, displayLimit]);

  const toggleVisible = showViewToggle && !lockView;

  if (loading) {
    return (
      <div className="space-y-1">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className={`${compact ? "h-5" : "h-7"} motion-safe:animate-pulse rounded bg-muted/30`} />
        ))}
      </div>
    );
  }
  if (error) {
    return (
      <div className="rounded border border-destructive/30 bg-destructive/5 px-3 py-2 text-[11px] text-destructive">
        Failed to load pairs: {error}
      </div>
    );
  }
  if (pools.length === 0) {
    return <p className="text-muted-foreground text-[11px]">No {viewMode === "rollup" ? "tokens" : "pairs"} found.</p>;
  }
  const rollupMode = viewMode === "rollup";
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1">
        {toggleVisible && (
          <div className="flex items-center rounded border border-border overflow-hidden mr-1">
            <button
              type="button"
              onClick={() => setViewMode("rollup")}
              className={`px-2 py-0.5 text-[10px] font-medium transition-colors ${
                viewMode === "rollup"
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              Tokens
            </button>
            <button
              type="button"
              onClick={() => setViewMode("pools")}
              className={`px-2 py-0.5 text-[10px] font-medium transition-colors ${
                viewMode === "pools"
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              Pools
            </button>
          </div>
        )}
        {showSort && (
          <>
            {SORT_OPTIONS.map(({ key, label }) => (
              <button
                key={key}
                type="button"
                onClick={() => setSortBy(key)}
                className={`rounded px-2 py-0.5 text-[10px] font-medium transition-colors ${
                  sortBy === key
                    ? "bg-primary/15 text-primary"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </>
        )}
        <span className="ml-auto text-[10px] text-muted-foreground/50">
          {sortedPools.length} {rollupMode ? "tokens" : "pairs"}
        </span>
      </div>
      <PairTable
        pools={sortedPools}
        sortBy={sortBy}
        onSortChange={setSortBy}
        compact={compact}
        rollupMode={rollupMode}
      />
    </div>
  );
}

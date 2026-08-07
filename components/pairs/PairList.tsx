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
    // Geometry-matched to the organism: page tables ride var(--row-h),
    // compact previews match PairTable's fixed h-6 rows. No pulse.
    return (
      <div className="space-y-1">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className={`skeleton rounded ${compact ? "h-6" : "h-[var(--row-h)]"}`} />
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
      <div className="flex flex-wrap items-center gap-1.5">
        {toggleVisible && (
          // Control-level segmented control (component grammar): bordered
          // container, h-7 segments, active = bg-secondary text-foreground.
          <div
            role="group"
            aria-label="View mode"
            className="mr-1 inline-flex items-center rounded border border-border p-0.5"
          >
            {(
              [
                ["rollup", "Tokens"],
                ["pools", "Pools"],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                aria-pressed={viewMode === mode}
                onClick={() => setViewMode(mode)}
                className={`h-7 rounded px-3 text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  viewMode === mode
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {showSort && (
          <>
            {SORT_OPTIONS.map(({ key, label }) => (
              // Chip grammar: h-6 hairline chips; selected = bg-primary/[0.10]
              // (tint elevation), border sharpens on hover — never thickens.
              <button
                key={key}
                type="button"
                aria-pressed={sortBy === key}
                onClick={() => setSortBy(key)}
                className={`h-6 rounded border px-2 text-[11px] font-mono transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  sortBy === key
                    ? "border-border bg-primary/[0.10] text-foreground"
                    : "border-border bg-card/60 text-muted-foreground hover:border-foreground/25 hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </>
        )}
        <span className="num ml-auto text-[10px] text-muted-foreground/50">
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

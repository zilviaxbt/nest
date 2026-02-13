"use client";

import { useEffect, useState, useMemo } from "react";
import { PairTable } from "./PairTable";
import { sortPools, type PoolSortBy } from "@/lib/sort-pools";
import type { Pool } from "@/lib/types";

type PairListProps = {
  limit?: number;
  token0?: string;
  token1?: string;
  showSort?: boolean;
  displayLimit?: number;
  compact?: boolean;
};

const SORT_OPTIONS: { key: PoolSortBy; label: string }[] = [
  { key: "tvl", label: "TVL" },
  { key: "volume", label: "Vol 24h" },
  { key: "volume7d", label: "Vol 7d" },
  { key: "apr", label: "APR" },
  { key: "reserves", label: "Reserves" },
  { key: "recent", label: "Recent" },
];

export function PairList({ limit = 20, token0, token1, showSort = false, displayLimit, compact = false }: PairListProps) {
  const [pools, setPools] = useState<Pool[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<PoolSortBy>("tvl");

  useEffect(() => {
    const params = new URLSearchParams();
    params.set("limit", String(limit));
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
  }, [limit, token0, token1]);

  const sortedPools = useMemo(() => {
    const sorted = sortPools(pools, sortBy);
    return displayLimit != null ? sorted.slice(0, displayLimit) : sorted;
  }, [pools, sortBy, displayLimit]);

  if (loading) {
    return (
      <div className="space-y-1">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="h-7 animate-pulse rounded bg-muted/30" />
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
    return <p className="text-muted-foreground text-[11px]">No pairs found.</p>;
  }
  return (
    <div className="space-y-2">
      {showSort && (
        <div className="flex items-center gap-1">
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
          <span className="ml-auto text-[10px] text-muted-foreground/50">{sortedPools.length} pairs</span>
        </div>
      )}
      <PairTable
        pools={sortedPools}
        sortBy={sortBy}
        onSortChange={setSortBy}
        compact={compact}
      />
    </div>
  );
}

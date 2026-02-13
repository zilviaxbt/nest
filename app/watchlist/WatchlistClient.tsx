"use client";

import { useEffect, useState, useMemo } from "react";
import { PairTable } from "@/components/pairs/PairTable";
import { sortPools, type PoolSortBy } from "@/lib/sort-pools";
import type { Pool } from "@/lib/types";

const SORT_OPTIONS: { key: PoolSortBy; label: string }[] = [
  { key: "tvl", label: "TVL" },
  { key: "volume", label: "Vol 24h" },
  { key: "volume7d", label: "Vol 7d" },
  { key: "apr", label: "APR" },
  { key: "reserves", label: "Reserves" },
  { key: "recent", label: "Recent" },
];

export function WatchlistClient() {
  const [favorites, setFavorites] = useState<Set<string>>(new Set());
  const [pools, setPools] = useState<Pool[]>([]);
  const [loading, setLoading] = useState(true);
  const [sortBy, setSortBy] = useState<PoolSortBy>("tvl");
  const [mounted, setMounted] = useState(false);

  // Load favorites from localStorage
  useEffect(() => {
    setMounted(true);
    try {
      const stored = localStorage.getItem("moonscreener_favorites");
      if (stored) setFavorites(new Set(JSON.parse(stored)));
    } catch {}
  }, []);

  // Listen for storage changes (in case user stars/unstars on another tab)
  useEffect(() => {
    const handler = () => {
      try {
        const stored = localStorage.getItem("moonscreener_favorites");
        if (stored) setFavorites(new Set(JSON.parse(stored)));
        else setFavorites(new Set());
      } catch {}
    };
    window.addEventListener("storage", handler);
    return () => window.removeEventListener("storage", handler);
  }, []);

  // Fetch all pools
  useEffect(() => {
    fetch("/api/pools?limit=100")
      .then(async (r) => {
        const data = await r.json();
        return Array.isArray(data) ? data : [];
      })
      .then(setPools)
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  // Filter to only favorited pools, then sort
  const watchlistPools = useMemo(() => {
    const filtered = pools.filter((p) => favorites.has(p.pool_name));
    return sortPools(filtered, sortBy);
  }, [pools, favorites, sortBy]);

  if (!mounted) return null;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-3">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-amber-500/10">
          <svg
            className="h-5 w-5 text-amber-400"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
          </svg>
        </div>
        <div>
          <h1 className="text-lg font-bold text-foreground">Watchlist</h1>
          <p className="text-[11px] text-muted-foreground">
            Your starred pairs from the screener — all in one place.
          </p>
        </div>
        <span className="ml-auto text-[10px] text-muted-foreground/50">
          {watchlistPools.length} pair{watchlistPools.length !== 1 ? "s" : ""}
        </span>
      </div>

      {/* Content */}
      {loading ? (
        <div className="space-y-1">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-7 animate-pulse rounded bg-muted/30" />
          ))}
        </div>
      ) : favorites.size === 0 ? (
        <div className="rounded-xl border border-border bg-card px-6 py-16 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-muted/20">
            <svg
              className="h-7 w-7 text-muted-foreground/40"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
            </svg>
          </div>
          <h2 className="text-sm font-bold text-foreground">No favorites yet</h2>
          <p className="mt-1.5 text-xs text-muted-foreground max-w-xs mx-auto leading-relaxed">
            Star any pair on the{" "}
            <a href="/" className="text-primary hover:underline">
              Screener
            </a>{" "}
            page and it will show up here with full stats.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {/* Sort options */}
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
          </div>

          {/* Reuse the same PairTable from the screener */}
          <PairTable
            pools={watchlistPools}
            sortBy={sortBy}
            onSortChange={setSortBy}
          />
        </div>
      )}
    </div>
  );
}

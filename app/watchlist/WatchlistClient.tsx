"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import {
  WatchlistBubbleList,
  WatchlistSortPills,
} from "@/components/watchlist/WatchlistBubbleList";
import { useFavorites } from "@/lib/hooks/useFavorites";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { sortPools, type PoolSortBy } from "@/lib/sort-pools";

export function WatchlistClient() {
  const { favorites } = useFavorites();
  const { pools, loading } = usePoolsData(100);
  const [sortBy, setSortBy] = useState<PoolSortBy>("mcap");

  const watchlistPools = useMemo(() => {
    const filtered = pools.filter((p) => favorites.has(p.pool_name));
    return sortPools(filtered, sortBy);
  }, [pools, favorites, sortBy]);

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-[14px] border border-amber-500/25 bg-amber-500/10">
          <svg
            className="h-5 w-5 text-amber-400"
            viewBox="0 0 24 24"
            fill="currentColor"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
          </svg>
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-bold text-foreground">Watchlist</h1>
          <p className="text-[11px] text-muted-foreground">
            Your starred pairs from the screener — all in one place.
          </p>
        </div>
        <span className="rounded-full bg-muted/40 px-2.5 py-1 text-[10px] font-medium text-muted-foreground">
          {watchlistPools.length} pair{watchlistPools.length !== 1 ? "s" : ""}
        </span>
      </div>

      {favorites.size === 0 && !loading ? (
        <div className="rounded-[28px] border border-border/40 bg-muted/20 px-6 py-16 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-muted/30">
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
          <p className="mx-auto mt-1.5 max-w-xs text-xs leading-relaxed text-muted-foreground">
            Star any pair on the{" "}
            <Link href="/screener" className="text-primary hover:underline">
              Screener
            </Link>{" "}
            page and it will show up here with full stats.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <WatchlistSortPills sortBy={sortBy} onSortChange={setSortBy} />
          <WatchlistBubbleList pools={watchlistPools} loading={loading} />
        </div>
      )}
    </div>
  );
}

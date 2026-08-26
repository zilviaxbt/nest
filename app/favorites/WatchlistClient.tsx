"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import {
  WatchlistBubbleList,
  WatchlistSortPills,
} from "@/components/watchlist/WatchlistBubbleList";
import { FollowedTradersSection } from "@/components/watchlist/FollowedTradersSection";
import { ScreenerDataAge } from "@/components/home/ScreenerDataAge";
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
    <div className="page-enter space-y-4">
      {/* Followed traders lead: they are per-wallet truth (derived from the
          WALLET_TRADE alert rules), while the starred pairs below are
          per-browser convenience. */}
      <FollowedTradersSection />

      {/* Watchlist is a DESK surface — panels stay translucent over the grid.
          No page title: the app header's breadcrumb already says DESK /
          FAVORITES. The trust chrome and the count ride the description
          line instead. */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p className="min-w-0 text-[12px] text-muted-foreground">
          Your starred pairs from the screener — all in one place.
        </p>
        <div className="flex shrink-0 items-center gap-3">
          {/* Trust chrome (docs/AURORA.md → data-age ticks): the list below IS
              the shared pools feed, so the screener's tick is truthful here. */}
          <ScreenerDataAge />
          <span className="num text-[11px] text-muted-foreground">
            {watchlistPools.length} pair{watchlistPools.length !== 1 ? "s" : ""}
          </span>
        </div>
      </div>

      {favorites.size === 0 && !loading ? (
        /* The bowl appears only in absence (docs/AURORA.md → EMPTY STATES). */
        <div className="flex flex-col items-center gap-3 rounded-lg border border-border/60 bg-card/60 px-6 py-16 text-center">
          <svg
            aria-hidden
            viewBox="0 0 48 48"
            className="h-12 w-12 text-border"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          >
            <path d="M7 19a17 17 0 0 0 34 0" />
            <path d="M7 19h34" />
          </svg>
          <p className="font-display text-[20px] font-medium leading-tight text-foreground">
            Nothing roosting here yet
          </p>
          <p className="mx-auto max-w-xs text-[12px] leading-relaxed text-muted-foreground">
            Star any pair on the screener and it will show up here with full
            stats.
          </p>
          <Link
            href="/screener"
            className="mt-1 flex h-9 items-center rounded border border-border bg-secondary/50 px-4 text-[13px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Browse the screener
          </Link>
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

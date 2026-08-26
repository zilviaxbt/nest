"use client";

import Link from "next/link";
import { useMemo } from "react";
import { WatchlistBubbleList } from "@/components/watchlist/WatchlistBubbleList";
import { useFavorites } from "@/lib/hooks/useFavorites";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { sortPools } from "@/lib/sort-pools";

export function WatchlistPanel({ onClose }: { onClose: () => void }) {
  const { favorites } = useFavorites();
  const { pools, loading } = usePoolsData(100);

  const watchlistPools = useMemo(() => {
    const filtered = pools.filter((p) => favorites.has(p.pool_name));
    return sortPools(filtered, "mcap").slice(0, 8);
  }, [pools, favorites]);

  return (
    <div
      role="dialog"
      aria-label="Favorites"
      className="l2-cast absolute right-0 z-[100] mt-2 w-[min(calc(var(--screen-w)_-_1.5rem),22rem)] overflow-hidden rounded border border-border bg-popover"
    >
      <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3.5">
        <div>
          <p className="text-sm font-semibold text-foreground">Favorites</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {favorites.size === 0
              ? "Star pairs to track them here"
              : `${favorites.size} starred pair${favorites.size === 1 ? "" : "s"}`}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close favorites"
          className="rounded-lg p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6L6 18" />
            <path d="M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div className="max-h-[min(60vh,28rem)] overflow-y-auto p-3">
        <WatchlistBubbleList
          pools={watchlistPools}
          compact
          loading={loading}
          emptyHint={
            <>
              No favorites yet. Star pairs on the{" "}
              <Link href="/screener" onClick={onClose} className="text-primary hover:underline">
                Screener
              </Link>
              .
            </>
          }
        />
      </div>

      <div className="border-t border-border p-3">
        <Link
          href="/favorites"
          onClick={onClose}
          className="flex w-full items-center justify-between rounded-xl border border-btn/50 bg-transparent px-3.5 py-2.5 text-[12px] font-semibold text-btn-ink transition-colors hover:border-primary hover:bg-primary/10 hover:text-primary"
        >
          <span>Open full favorites</span>
          <span aria-hidden>→</span>
        </Link>
      </div>
    </div>
  );
}

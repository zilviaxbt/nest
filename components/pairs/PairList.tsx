"use client";

import { useEffect, useRef, useState, useMemo, type ReactNode } from "react";
import { PairTable, poolFavoriteKey } from "./PairTable";
import { markPairListFetched } from "./pair-list-feed";
import { sortPools, type PoolSortBy } from "@/lib/sort-pools";
import { useFavorites } from "@/lib/hooks/useFavorites";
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
  /** Adds the Chart + Trade columns — see PairTable's `showActions`. */
  showActions?: boolean;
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
  /**
   * Silent background re-fetch cadence (ms) for the internal /api/pools feed —
   * no skeleton, rows snap in place. Used by the My Nest Live DEX Tokens
   * widget so its data-age tick counts a live feed. Ignored with externalPools.
   */
  refreshMs?: number;
  /**
   * Pin favorited rows above the rest, each group keeping the chosen sort.
   * Applied only when favorites exist, so an unstarred board is untouched.
   * Opt-in (the My Nest Live DEX Tokens widget) — this is how First Flight's
   * starred tokens shape the board (docs/AURORA.md → First Flight onboarding:
   * "assembling the user's initial My Nest").
   */
  favoritesFirst?: boolean;
  /** Rendered at the toolbar rail's right end (it carries its own ml-auto) —
   * Live DEX passes its TVL / Vol 24h chips there. */
  toolbarEnd?: ReactNode;
  /** Table drops its own card ground — for widget frames that already paint
   * one (see PairTable's `flush`: one ground per surface). */
  flush?: boolean;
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
  showActions = false,
  defaultView = "rollup",
  showViewToggle = true,
  externalPools,
  externalLoading,
  externalError,
  lockView,
  refreshMs,
  favoritesFirst = false,
  toolbarEnd,
  flush = false,
}: PairListProps) {
  const [pools, setPools] = useState<Pool[]>(externalPools ?? []);
  const [loading, setLoading] = useState(externalPools == null);
  const [error, setError] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<PoolSortBy>("mcap");
  const [viewMode, setViewMode] = useState<ViewMode>(lockView ?? defaultView);
  // Bumped by the silent-refresh interval; data updates SNAP (motion table) —
  // no skeleton, no row animation.
  const [refreshTick, setRefreshTick] = useState(0);
  // Live favorites (localStorage-synced) for the opt-in favorites-first
  // partition — starring anywhere reorders here on the same tick.
  const { favorites } = useFavorites();
  const useExternal = externalPools != null;
  // Tracks whether the CURRENT query params already delivered rows, so a
  // background refresh never flashes the skeleton over live data.
  const paramsKey = `${limit}|${token0 ?? ""}|${token1 ?? ""}|${viewMode}`;
  const deliveredKey = useRef<string | null>(null);
  // The read currently out, if any. The silent-refresh interval skips a tick
  // while one is pending: a bump re-runs the fetch effect, which marks the
  // pending read stale, so against a backend slower than refreshMs every reply
  // would be thrown away while the requests stacked and the list froze.
  const inFlightRef = useRef<object | null>(null);

  useEffect(() => {
    if (useExternal) {
      setPools(externalPools ?? []);
      setLoading(Boolean(externalLoading));
      setError(externalError ?? null);
      return;
    }
    const silent = deliveredKey.current === paramsKey;
    if (!silent) setLoading(true);
    setError(null);
    // A view/params switch doesn't abort the in-flight request, so a slow
    // reply for the previous params could land last and overwrite the current
    // view's rows (and stamp deliveredKey with the old key). The stale flag —
    // flipped by the effect cleanup — turns a superseded reply into a no-op.
    let stale = false;
    const params = new URLSearchParams();
    params.set("limit", String(limit));
    params.set("view", viewMode);
    if (token0) params.set("token0", token0);
    if (token1) params.set("token1", token1);
    const request = {};
    inFlightRef.current = request;
    fetch(`/api/pools?${params}`)
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok) {
          throw new Error((data as { error?: string })?.error ?? r.statusText);
        }
        return Array.isArray(data) ? data : [];
      })
      .then((rows) => {
        if (stale) return;
        markPairListFetched();
        deliveredKey.current = paramsKey;
        setPools(rows);
      })
      .catch((e) => {
        // A background refresh hiccup must not flip a populated list into an
        // error state — the data-age tick already reports the growing age.
        if (!stale && !silent) setError(e instanceof Error ? e.message : "Failed to load");
      })
      .finally(() => {
        if (inFlightRef.current === request) inFlightRef.current = null;
        if (!stale && !silent) setLoading(false);
      });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramsKey, refreshTick, useExternal, externalPools, externalLoading, externalError]);

  useEffect(() => {
    if (!refreshMs || useExternal) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "hidden" || inFlightRef.current) return;
      setRefreshTick((n) => n + 1);
    }, refreshMs);
    return () => window.clearInterval(id);
  }, [refreshMs, useExternal]);

  const sortedPools = useMemo(() => {
    let sorted = sortPools(pools, sortBy);
    if (favoritesFirst && favorites.size > 0) {
      // Stable partition: starred rows lead, both groups keep the chosen
      // sort. Keyed exactly as the star column stores them (poolFavoriteKey).
      const isFav = (p: Pool) =>
        favorites.has(poolFavoriteKey(p, viewMode === "rollup"));
      sorted = [...sorted.filter(isFav), ...sorted.filter((p) => !isFav(p))];
    }
    return displayLimit != null ? sorted.slice(0, displayLimit) : sorted;
  }, [pools, sortBy, displayLimit, favoritesFirst, favorites, viewMode]);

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
        {/* Owner ruling 2026-08-26: the row count leaves and the caller's
            end-slot (Live DEX passes its TVL / Vol 24h chips) takes the
            rail's right end — same h-6 chip grammar as the sort chips. */}
        {toolbarEnd ?? null}
      </div>
      <PairTable
        pools={sortedPools}
        sortBy={sortBy}
        onSortChange={setSortBy}
        compact={compact}
        rollupMode={rollupMode}
        showActions={showActions}
        flush={flush}
      />
    </div>
  );
}

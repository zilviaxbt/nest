"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import type { Pool } from "@/lib/types";
import { hydrateTokenImagesFromPools } from "@/lib/token-image-cache";
import { hydratePriceChangesFromPools } from "@/lib/price-change-cache";

/**
 * Global in-memory pools cache — shared across all components
 * that need the general pool list. Prevents TrendingBanner,
 * TrendingClient, WatchlistClient, etc. from each making their
 * own redundant /api/pools request.
 */
let cachedPools: Pool[] | null = null;
let cacheTimestamp = 0;
let inflight: Promise<Pool[]> | null = null;
let lastError: string | null = null;
// Raw body of the last accepted fetch. When a refresh returns byte-identical
// pools (quiet market), we keep the array identity and skip the subscriber
// fan-out — same change-guard convention as token-image-cache /
// price-change-cache. Reset whenever a seed replaces cachedPools, so the
// guard never compares against a payload that is no longer what we hold.
let lastPayloadText: string | null = null;

const CACHE_TTL_MS = 30_000; // 30s — matches server-side cache TTL

// Check faster than the TTL so a refresh lands shortly after expiry instead of
// up to a full extra interval later; ticks are no-ops while the cache is fresh.
const REFRESH_CHECK_MS = 10_000;

type Listener = () => void;
const listeners = new Set<Listener>();
function notify() {
  for (const fn of listeners) fn();
}

// ── Shared background refresh ──────────────────────────────────────────
// One poller for all subscribers (same pattern as useLiveTrades): while any
// component is mounted and the tab is visible, re-fetch once the TTL lapses.
// Without this the screener froze at first paint while trade-flash made it
// look live.
let subscriberCount = 0;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
// The refresh must satisfy the largest limit any subscriber ever asked for,
// otherwise a small widget's refresh could shrink the shared list.
let refreshLimit = 100;
let lastRefreshAttempt = 0;

function refreshTick() {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  const now = Date.now();
  if (cachedPools && now - cacheTimestamp < CACHE_TTL_MS) return; // still fresh
  // Back off failed refreshes to the TTL cadence instead of every check tick.
  if (now - lastRefreshAttempt < CACHE_TTL_MS) return;
  lastRefreshAttempt = now;
  fetchPoolsOnce(refreshLimit).catch(() => {
    // Keep showing the stale-but-working data; the next TTL lapse retries.
  });
}

function startRefresh() {
  if (!refreshTimer) refreshTimer = setInterval(refreshTick, REFRESH_CHECK_MS);
}

function stopRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

function onVisibility() {
  if (document.visibilityState === "visible" && subscriberCount > 0) {
    refreshTick();
    startRefresh();
  } else {
    stopRefresh();
  }
}

function hydrateFromPools(pools: Pool[], notifyListeners = true): void {
  hydrateTokenImagesFromPools(pools, { notifyListeners });
  hydratePriceChangesFromPools(
    pools as Array<Pool & { price_change_24h?: number | null }>,
    { notifyListeners },
  );
}

/**
 * Seed the shared client cache from SSR-prefetched pools so HotPairs /
 * TrendingBanner / LiveDexSection paint without a duplicate cold fetch.
 */
export function seedPoolsData(pools: Pool[], opts?: { notifyListeners?: boolean }): void {
  if (!Array.isArray(pools) || pools.length === 0) return;
  // Never seed during SSR: the server-rendered HTML must be deterministic
  // (the shell banner always renders its placeholder branch), and a module
  // cache on the server would leak between requests. The client re-seeds
  // pre-paint via SeedPoolsData's useLayoutEffect.
  if (typeof window === "undefined") return;
  const shouldNotify = opts?.notifyListeners !== false;
  // Always hydrate enrichment caches from the latest Nest payload — silently
  // when seeding from a component render (notifying would setState other
  // components mid-render).
  hydrateFromPools(pools, shouldNotify);
  // Don't overwrite a fresher client refresh — still notify so late subscribers update.
  if (cachedPools && Date.now() - cacheTimestamp < CACHE_TTL_MS) {
    if (shouldNotify) notify();
    return;
  }
  cachedPools = pools;
  cacheTimestamp = Date.now();
  lastError = null;
  lastPayloadText = null;
  if (shouldNotify) notify();
}

/**
 * Epoch ms of the last successful pools payload (SSR seed or client fetch);
 * null before any data lands. Drives the screener page header's data-age
 * tick (docs/AURORA.md → trust chrome).
 */
export function getPoolsLastUpdated(): number | null {
  return cacheTimestamp > 0 ? cacheTimestamp : null;
}

async function fetchPoolsOnce(limit: number): Promise<Pool[]> {
  refreshLimit = Math.max(refreshLimit, limit);
  const now = Date.now();
  if (cachedPools && now - cacheTimestamp < CACHE_TTL_MS) {
    return cachedPools;
  }
  if (inflight) return inflight;

  const params = new URLSearchParams({
    limit: String(limit),
    view: "rollup",
  });

  inflight = fetch(`/api/pools?${params}`)
    .then(async (r) => {
      // Never cache a failure as an empty list — callers must be able to tell a
      // 429/5xx apart from a genuinely empty screener.
      if (!r.ok) throw new Error(`/api/pools failed (${r.status})`);
      const text = await r.text();
      if (cachedPools && text === lastPayloadText) {
        // Unchanged payload: refresh the TTL stamp (data-age chrome counts
        // from it) and the enrichment caches' freshness stamps, but keep the
        // array identity and skip the subscriber fan-out — hydration's own
        // change guards stay silent on identical values.
        cacheTimestamp = Date.now();
        lastError = null;
        hydrateFromPools(cachedPools);
        return cachedPools;
      }
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      if (!Array.isArray(data)) throw new Error("/api/pools returned an unexpected payload");
      const pools = data as Pool[];
      cachedPools = pools;
      cacheTimestamp = Date.now();
      lastError = null;
      lastPayloadText = text;
      hydrateFromPools(pools);
      notify();
      return pools;
    })
    .catch((e: unknown) => {
      // cachedPools / cacheTimestamp stay untouched so the next caller retries
      // instead of reading a failure back out of the 30s cache. Only surface
      // the error when there is nothing to show — a background refresh hiccup
      // must not flip a populated screener into an error state.
      if (!cachedPools) {
        lastError = e instanceof Error ? e.message : "Failed to load";
        notify();
      }
      throw e;
    })
    .finally(() => {
      inflight = null;
    });

  return inflight;
}

/**
 * Hook that returns the shared pool list. Multiple components
 * calling this hook will share a single fetch and cache.
 *
 * @param limit Max pools to fetch (default 100). Only the first
 *              call's limit is used; subsequent calls reuse the cache.
 */
export function usePoolsData(limit = 100): {
  pools: Pool[];
  loading: boolean;
  error: string | null;
} {
  const [, setTick] = useState(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const listener = () => {
      if (mounted.current) setTick((n) => n + 1);
    };
    listeners.add(listener);
    subscriberCount += 1;
    if (subscriberCount === 1) {
      document.addEventListener("visibilitychange", onVisibility);
      startRefresh();
    }
    return () => {
      mounted.current = false;
      listeners.delete(listener);
      subscriberCount = Math.max(0, subscriberCount - 1);
      if (subscriberCount === 0) {
        stopRefresh();
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, []);

  const doFetch = useCallback(() => {
    // Even when SSR already seeded, this records the limit and warms the cache;
    // the shared refresh poller re-fetches once the 30s TTL lapses.
    fetchPoolsOnce(limit).catch(() => {
      // Failure state lives in the shared store; the notify() re-renders us.
    });
  }, [limit]);

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  return {
    pools: cachedPools ?? [],
    // A failed fetch must not read as "still loading" forever.
    loading: cachedPools === null && lastError === null,
    error: lastError,
  };
}

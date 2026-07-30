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

const CACHE_TTL_MS = 30_000; // 30s — matches server-side cache TTL

type Listener = () => void;
const listeners = new Set<Listener>();
function notify() {
  for (const fn of listeners) fn();
}

function hydrateFromPools(pools: Pool[]): void {
  hydrateTokenImagesFromPools(pools);
  hydratePriceChangesFromPools(
    pools as Array<Pool & { price_change_24h?: number | null }>,
  );
}

/**
 * Seed the shared client cache from SSR-prefetched pools so HotPairs /
 * TrendingBanner / LiveDexSection paint without a duplicate cold fetch.
 */
export function seedPoolsData(pools: Pool[], opts?: { notifyListeners?: boolean }): void {
  if (!Array.isArray(pools) || pools.length === 0) return;
  const shouldNotify = opts?.notifyListeners !== false;
  // Always hydrate enrichment caches from the latest Nest payload.
  hydrateFromPools(pools);
  // Don't overwrite a fresher client refresh — still notify so late subscribers update.
  if (cachedPools && Date.now() - cacheTimestamp < CACHE_TTL_MS) {
    if (shouldNotify) notify();
    return;
  }
  cachedPools = pools;
  cacheTimestamp = Date.now();
  lastError = null;
  if (shouldNotify) notify();
}

async function fetchPoolsOnce(limit: number): Promise<Pool[]> {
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
      const data = await r.json();
      if (!Array.isArray(data)) throw new Error("/api/pools returned an unexpected payload");
      const pools = data as Pool[];
      cachedPools = pools;
      cacheTimestamp = Date.now();
      lastError = null;
      hydrateFromPools(pools);
      notify();
      return pools;
    })
    .catch((e: unknown) => {
      // cachedPools / cacheTimestamp stay untouched so the next caller retries
      // instead of reading a failure back out of the 30s cache.
      lastError = e instanceof Error ? e.message : "Failed to load";
      notify();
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
    return () => {
      mounted.current = false;
      listeners.delete(listener);
    };
  }, []);

  const doFetch = useCallback(() => {
    // If SSR already seeded, still schedule a background refresh when TTL expires
    // via the normal fetchPoolsOnce TTL check — but don't block UI.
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

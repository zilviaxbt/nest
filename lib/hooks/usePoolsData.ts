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
      const data = await r.json();
      const pools = Array.isArray(data) ? (data as Pool[]) : [];
      cachedPools = pools;
      cacheTimestamp = Date.now();
      hydrateFromPools(pools);
      notify();
      return pools;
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
  const [error, setError] = useState<string | null>(null);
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
    fetchPoolsOnce(limit)
      .then(() => {
        if (mounted.current) setError(null);
      })
      .catch((e) => {
        if (mounted.current) {
          setError(e instanceof Error ? e.message : "Failed to load");
        }
      });
  }, [limit]);

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  return {
    pools: cachedPools ?? [],
    loading: cachedPools === null,
    error,
  };
}

"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { isPriceStale, PRICE_STALE_MS } from "@/lib/cache-staleness";
import { usePoll } from "@/lib/hooks/usePoll";
import { useHydrated } from "@/lib/use-hydrated";

/** Global in-memory 24h price-change cache (percent), shared across components. */
const cache = new Map<string, number>();
const inflight = new Map<string, Promise<void>>();
// Last fetch/seed time per lowercased id — entries older than PRICE_STALE_MS
// are re-fetched instead of frozen at their first value forever.
const fetchedAt = new Map<string, number>();

type Listener = () => void;
const listeners = new Set<Listener>();

function notify() {
  for (const fn of listeners) fn();
}

const CHUNK_SIZE = 40;

async function fetchAndCache(ids: string[]): Promise<void> {
  if (ids.length === 0) return;

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + CHUNK_SIZE));
  }

  await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const res = await fetch(
          `/api/price-changes?ids=${chunk.map(encodeURIComponent).join(",")}`,
        );
        if (!res.ok) return;
        const data: Record<string, number> = await res.json();
        // Stamp every requested id — even ones the server had no value for —
        // so the staleness predicate throttles retries to one per TTL.
        const now = Date.now();
        for (const id of chunk) fetchedAt.set(id.toLowerCase(), now);
        for (const [id, value] of Object.entries(data)) {
          if (typeof value === "number" && Number.isFinite(value)) {
            cache.set(id, value);
            cache.set(id.toLowerCase(), value);
          }
        }
        notify();
      } catch {
        /* retry on next ensure */
      }
    }),
  );
}

let pendingIds = new Set<string>();
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
const DEBOUNCE_MS = 150;

function flushPending(): void {
  if (pendingIds.size === 0) return;
  const missing = Array.from(pendingIds);
  pendingIds = new Set();

  const key = missing
    .map((id) => id.toLowerCase())
    .sort()
    .join(",");
  if (inflight.has(key)) return;

  const promise = fetchAndCache(missing).finally(() => {
    for (const id of missing) {
      inflight.delete(id);
      inflight.delete(id.toLowerCase());
    }
    inflight.delete(key);
  });

  inflight.set(key, promise);
  for (const id of missing) {
    inflight.set(id, promise);
    inflight.set(id.toLowerCase(), promise);
  }
}

/** Request 24h % changes for IDs not yet cached or gone stale. Debounced + coalesced. */
export function ensurePriceChanges(ids: string[]): void {
  const now = Date.now();
  let added = false;
  for (const id of ids) {
    if (!id) continue;
    const lower = id.toLowerCase();
    // Cached values expire after PRICE_STALE_MS; pool-covered ids are stamped
    // fresh by hydratePriceChangesFromPools so this stays a no-op for them.
    const known = cache.has(id) || cache.has(lower);
    if (known && !isPriceStale(fetchedAt.get(lower), now)) continue;
    if (
      !inflight.has(id) &&
      !inflight.has(lower) &&
      !pendingIds.has(id) &&
      !pendingIds.has(lower)
    ) {
      pendingIds.add(id);
      added = true;
    }
  }
  if (!added) return;

  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(flushPending, DEBOUNCE_MS);
}

export function getCachedPriceChange(id: string): number | undefined {
  return cache.get(id) ?? cache.get(id.toLowerCase());
}

type PoolChangeSeed = {
  token0_asset_id?: string | null;
  token1_asset_id?: string | null;
  price_change_24h?: number | null;
};

/**
 * Seed %24h from pool rows so banner/table skip `/api/price-changes`
 * for tokens Nest already included on `/listed-tokens`.
 *
 * Overwrites cached values — pool payloads are the freshest source, and the
 * old skip-if-cached seeding left this cache frozen at first paint even as
 * the pools poller refreshed the table rows around it.
 */
export function hydratePriceChangesFromPools(
  pools: PoolChangeSeed[],
  opts?: { notifyListeners?: boolean },
): void {
  if (!Array.isArray(pools) || pools.length === 0) return;
  let changed = false;
  const now = Date.now();
  for (const p of pools) {
    const pct = p.price_change_24h;
    if (pct == null || !Number.isFinite(Number(pct))) continue;
    const value = Number(pct);
    // Rollup rows price the base (token0) token.
    const id = p.token0_asset_id;
    if (!id) continue;
    const lower = id.toLowerCase();
    fetchedAt.set(lower, now);
    if (cache.get(id) !== value || cache.get(lower) !== value) {
      cache.set(id, value);
      cache.set(lower, value);
      changed = true;
    }
  }
  // See hydrateTokenImagesFromPools — silent mode for render-phase seeding.
  if (changed && opts?.notifyListeners !== false) notify();
}

/**
 * Returns a Record of 24h % changes for the given asset IDs.
 * Fetches any IDs not yet in the global cache; re-renders on updates.
 */
export function usePriceChanges(assetIds: string[]): Record<string, number> {
  const hydrated = useHydrated();
  const [, setTick] = useState(0);
  const prevIds = useRef("");

  useEffect(() => {
    const listener = () => setTick((n) => n + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const idsKey = assetIds.join(",");
  const doFetch = useCallback(() => {
    if (assetIds.length > 0) ensurePriceChanges(assetIds);
  }, [idsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (idsKey !== prevIds.current) {
      prevIds.current = idsKey;
      doFetch();
    }
  }, [idsKey, doFetch]);

  // Re-ensure on the staleness cadence so %24h refreshes even when the ids
  // list never changes. Pool-covered ids are stamped fresh by the pools
  // poller's hydrate, so this only fetches ids that actually went stale.
  usePoll(doFetch, { intervalMs: PRICE_STALE_MS, immediate: false });

  // Hydration must not see the cache: streamed sections hydrate after the
  // shell has already seeded/refreshed it, so reading here would diverge
  // from the server-rendered HTML (%24h cells flashing hydration errors).
  const result: Record<string, number> = {};
  if (!hydrated) return result;
  for (const id of assetIds) {
    const cached = cache.get(id) ?? cache.get(id.toLowerCase());
    if (cached != null) {
      result[id] = cached;
    }
  }
  return result;
}

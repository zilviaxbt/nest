"use client";

import { useState, useEffect, useCallback, useRef } from "react";

/** Global in-memory 24h price-change cache (percent), shared across components. */
const cache = new Map<string, number>();
const inflight = new Map<string, Promise<void>>();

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

/** Request 24h % changes for IDs not yet cached. Debounced + coalesced. */
export function ensurePriceChanges(ids: string[]): void {
  let added = false;
  for (const id of ids) {
    if (!id) continue;
    const lower = id.toLowerCase();
    if (
      !cache.has(id) &&
      !cache.has(lower) &&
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
 */
export function hydratePriceChangesFromPools(pools: PoolChangeSeed[]): void {
  if (!Array.isArray(pools) || pools.length === 0) return;
  let added = false;
  for (const p of pools) {
    const pct = p.price_change_24h;
    if (pct == null || !Number.isFinite(Number(pct))) continue;
    const value = Number(pct);
    // Rollup rows price the base (token0) token.
    const id = p.token0_asset_id;
    if (!id) continue;
    if (!cache.has(id) && !cache.has(id.toLowerCase())) {
      cache.set(id, value);
      cache.set(id.toLowerCase(), value);
      added = true;
    }
  }
  if (added) notify();
}

/**
 * Returns a Record of 24h % changes for the given asset IDs.
 * Fetches any IDs not yet in the global cache; re-renders on updates.
 */
export function usePriceChanges(assetIds: string[]): Record<string, number> {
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

  const result: Record<string, number> = {};
  for (const id of assetIds) {
    const cached = cache.get(id) ?? cache.get(id.toLowerCase());
    if (cached != null) {
      result[id] = cached;
    }
  }
  return result;
}

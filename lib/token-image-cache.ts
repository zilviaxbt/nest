"use client";

import { useState, useEffect, useCallback, useRef } from "react";

// ── Types ──────────────────────────────────────────────────────────────
export type TokenImgInfo = {
  image?: string | null;
  price_usd?: number | null;
};

// ── Global in-memory cache (persists across client-side navigations) ──
const cache = new Map<string, TokenImgInfo>();
const inflight = new Map<string, Promise<void>>();

// Listeners that get notified when new data arrives
type Listener = () => void;
const listeners = new Set<Listener>();

function notify() {
  for (const fn of listeners) fn();
}

// ── Fetch + cache a batch of IDs ───────────────────────────────────────
const CHUNK_SIZE = 30;

async function fetchAndCache(ids: string[]): Promise<void> {
  if (ids.length === 0) return;

  // Split into chunks
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + CHUNK_SIZE));
  }

  await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const res = await fetch(
          `/api/token-images?ids=${chunk.map(encodeURIComponent).join(",")}`
        );
        if (!res.ok) return;
        const data: Record<string, TokenImgInfo> = await res.json();
        for (const [id, info] of Object.entries(data)) {
          cache.set(id, info);
        }
        // Mark IDs that returned nothing so we don't re-fetch
        for (const id of chunk) {
          if (!cache.has(id)) {
            cache.set(id, { image: null, price_usd: null });
          }
        }
        notify();
      } catch {
        // Silently ignore – next render will retry missing IDs
      }
    })
  );
}

// ── Public helpers ─────────────────────────────────────────────────────

/** Look up a single ID from the cache (sync, returns undefined if not cached) */
export function getCachedTokenImage(id: string): TokenImgInfo | undefined {
  return cache.get(id);
}

/** Request images for a list of IDs, fetching any that aren't cached yet */
export function ensureTokenImages(ids: string[]): void {
  const missing = ids.filter((id) => !cache.has(id) && !inflight.has(id));
  if (missing.length === 0) return;

  // Create a single shared promise for this batch
  const key = missing.sort().join(",");
  if (inflight.has(key)) return;

  const promise = fetchAndCache(missing).finally(() => {
    // Clean up inflight entries
    for (const id of missing) inflight.delete(id);
    inflight.delete(key);
  });

  inflight.set(key, promise);
  for (const id of missing) inflight.set(id, promise);
}

// ── React hook ─────────────────────────────────────────────────────────

/**
 * Returns a Record of token image info for the given asset IDs.
 * Automatically fetches any IDs not yet in the global cache.
 * Re-renders when new data arrives.
 */
export function useTokenImages(
  assetIds: string[]
): Record<string, TokenImgInfo> {
  const [, setTick] = useState(0);
  const prevIds = useRef("");

  // Subscribe to cache updates
  useEffect(() => {
    const listener = () => setTick((n) => n + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  // Trigger fetch for any missing IDs
  const idsKey = assetIds.join(",");
  const doFetch = useCallback(() => {
    if (assetIds.length > 0) ensureTokenImages(assetIds);
  }, [idsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (idsKey !== prevIds.current) {
      prevIds.current = idsKey;
      doFetch();
    }
  }, [idsKey, doFetch]);

  // Build result from cache
  const result: Record<string, TokenImgInfo> = {};
  for (const id of assetIds) {
    const cached = cache.get(id);
    if (cached) result[id] = cached;
  }
  return result;
}

"use client";

import { useState, useEffect, useCallback, useRef } from "react";

// ── Types ──────────────────────────────────────────────────────────────
export type TokenImgInfo = {
  image?: string | null;
  price_usd?: number | null;
  asset_address?: string | null;
  description?: string | null;
  supply?: string | null;
  decimals?: number | null;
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
          // Cache rows with images (or price data). Skip caching image-less rows so
          // DexScreener / backend backfill can populate logos on a later pass.
          if (info.image || info.price_usd != null) {
            cache.set(id, info);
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
  return cache.get(id) ?? cache.get(id.toLowerCase());
}

type PoolLogoSeed = {
  token0_asset_id?: string | null;
  token1_asset_id?: string | null;
  token0_image?: string | null;
  token1_image?: string | null;
  price_usd?: number | null;
};

/**
 * Seed the image cache from pool rows so components don't re-hit
 * `/api/token-images` for logos/prices Nest already returned.
 */
export function hydrateTokenImagesFromPools(pools: PoolLogoSeed[]): void {
  if (!Array.isArray(pools) || pools.length === 0) return;
  let added = false;
  const put = (id: string, info: TokenImgInfo) => {
    const lower = id.toLowerCase();
    if (cache.has(id) || cache.has(lower)) return;
    cache.set(id, info);
    if (lower !== id) cache.set(lower, info);
    added = true;
  };
  for (const p of pools) {
    const id0 = p.token0_asset_id;
    if (id0 && (p.token0_image || p.price_usd != null)) {
      put(id0, {
        image: p.token0_image ?? null,
        price_usd: p.price_usd ?? null,
        asset_address: id0,
      });
    }
    const id1 = p.token1_asset_id;
    if (id1 && p.token1_image) {
      put(id1, {
        image: p.token1_image,
        price_usd: null,
        asset_address: id1,
      });
    }
  }
  if (added) notify();
}

// ── Debounce buffer: coalesce rapid ensureTokenImages calls ──────────
let pendingIds = new Set<string>();
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
const DEBOUNCE_MS = 150;

function flushPending(): void {
  if (pendingIds.size === 0) return;
  const missing = Array.from(pendingIds);
  pendingIds = new Set();

  const key = missing.sort().join(",");
  if (inflight.has(key)) return;

  const promise = fetchAndCache(missing).finally(() => {
    for (const id of missing) inflight.delete(id);
    inflight.delete(key);
  });

  inflight.set(key, promise);
  for (const id of missing) inflight.set(id, promise);
}

/** Request images for a list of IDs, fetching any that aren't cached yet.
 *  Calls are debounced (150ms) to coalesce rapid successive calls into
 *  fewer, larger batches — prevents the 20+ request spam from launches page. */
export function ensureTokenImages(ids: string[]): void {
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
    const cached = cache.get(id) ?? cache.get(id.toLowerCase());
    if (cached) result[id] = cached;
  }
  return result;
}

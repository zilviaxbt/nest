"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { usePoll } from "@/lib/hooks/usePoll";
import { fetchProfilesBatch } from "@/lib/profile/client";
import {
  createProfileCache,
  PROFILE_CACHE_TTL_MS,
  type CachedProfile,
} from "@/lib/profile/profile-cache";

/**
 * THE one way client components learn about claimed profiles: a global
 * in-memory cache (persists across client-side navigations) fed by
 * GET /api/profile/batch, with in-flight dedupe, ~60s TTL and negative
 * caching for unclaimed wallets. Logic lives in profile-cache.ts; this file
 * only binds it to React and the real fetcher.
 */
const sharedProfileCache = createProfileCache({
  fetchBatch: (addresses) => fetchProfilesBatch(addresses),
});

/** Sync cache read for non-hook code. undefined = unknown, null = unclaimed. */
export function getCachedProfile(address: string | null | undefined): CachedProfile {
  return sharedProfileCache.profileFor(address);
}

/**
 * Batch-resolve profiles for the wallets a component renders. Returns a
 * stable `profileFor(address)` lookup: a PublicProfile when claimed, null
 * when confirmed unclaimed, undefined while unknown — callers render their
 * pre-profile fallback for both falsy states, so "loading" never flashes.
 */
export function useProfiles(addresses: Array<string | null | undefined>): {
  profileFor: (address: string | null | undefined) => CachedProfile;
} {
  const [, setTick] = useState(0);
  const prevKey = useRef("");

  // Subscribe to cache updates (same idiom as useTokenImages).
  useEffect(() => sharedProfileCache.subscribe(() => setTick((n) => n + 1)), []);

  // Sorted, lowercased key: chat reorders/paginates messages without changing
  // the wallet set, and that must not look like a new request.
  const idsKey = addresses
    .filter((a): a is string => Boolean(a))
    .map((a) => a.toLowerCase())
    .sort()
    .join(",");
  const doEnsure = useCallback(() => {
    if (addresses.length > 0) sharedProfileCache.ensureProfiles(addresses);
  }, [idsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (idsKey !== prevKey.current) {
      prevKey.current = idsKey;
      doEnsure();
    }
  }, [idsKey, doEnsure]);

  // Re-ensure on the TTL cadence so long-lived panels (chat stays mounted for
  // hours) pick up renames/new claims even when the address set never changes.
  usePoll(doEnsure, { intervalMs: PROFILE_CACHE_TTL_MS, immediate: false });

  const profileFor = useCallback(
    (address: string | null | undefined) => sharedProfileCache.profileFor(address),
    [],
  );
  return { profileFor };
}

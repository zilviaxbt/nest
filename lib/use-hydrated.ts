"use client";

import { useSyncExternalStore } from "react";

const emptySubscribe = () => () => {};

/**
 * False during SSR AND the client's hydration render, true immediately after.
 *
 * React guarantees useSyncExternalStore returns the server snapshot for the
 * hydration render, then re-renders with the client snapshot — which makes
 * this the sanctioned way to keep SSR'd HTML deterministic when a component
 * reads from a mutable client-side cache that may already be populated by the
 * time a streamed section hydrates (the source of our TVL / %24h hydration
 * mismatches). Gate the cache read on this instead of a useEffect+setState
 * "mounted" flag: same behavior, one less render.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
}

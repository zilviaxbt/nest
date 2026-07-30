"use client";

import { useLayoutEffect } from "react";
import { seedPoolsData } from "@/lib/hooks/usePoolsData";
import type { Pool } from "@/lib/types";

/**
 * Seeds the shared client pools cache from SSR.
 * - During render (silent): siblings below this node see pools on first paint.
 * - useLayoutEffect (notify): banner above the page re-renders before browser paint.
 */
export function SeedPoolsData({ pools }: { pools: Pool[] }) {
  if (pools.length > 0) {
    seedPoolsData(pools, { notifyListeners: false });
  }

  useLayoutEffect(() => {
    if (pools.length > 0) seedPoolsData(pools);
  }, [pools]);

  return null;
}

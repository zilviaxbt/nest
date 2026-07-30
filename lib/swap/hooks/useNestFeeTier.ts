"use client";

import { useEffect, useRef, useState } from "react";
import { fetchFeeTier } from "../client";
import type { NestFeeTier } from "../types";

/** Refresh cadence for the wallet's $NEST valuation (ms). */
const REFRESH_INTERVAL_MS = 30_000;

/**
 * Loads and periodically refreshes the connected wallet's treasury fee tier.
 *
 * The USD value of $NEST holdings is re-checked every 30s so the widget can show
 * whether the wallet qualifies for the discounted fee. The server remains the
 * source of truth for the fee actually charged on a quote.
 */
export function useNestFeeTier(address: string | null | undefined): {
  feeTier: NestFeeTier | null;
  loading: boolean;
} {
  const [feeTier, setFeeTier] = useState<NestFeeTier | null>(null);
  const [loading, setLoading] = useState(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    const load = () => {
      setLoading(true);
      fetchFeeTier(address ?? null, controller.signal)
        .then((t) => {
          if (!cancelled) setFeeTier(t);
        })
        .catch(() => {
          /* keep last known tier on transient failure */
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };

    load();
    // Only poll on-chain holdings while a wallet is connected.
    if (address) {
      timerRef.current = setInterval(load, REFRESH_INTERVAL_MS);
    }

    return () => {
      cancelled = true;
      controller.abort();
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [address]);

  return { feeTier, loading };
}

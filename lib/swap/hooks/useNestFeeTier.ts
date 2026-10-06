"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePoll } from "@/lib/hooks/usePoll";
import { fetchFeeTier } from "../client";
import type { NestFeeTier } from "../types";

/** Refresh cadence for the wallet's $NEST valuation (ms). */
const REFRESH_INTERVAL_MS = 30_000;

/**
 * Loads and periodically refreshes the connected wallet's treasury fee tier.
 *
 * The USD value of $NEST holdings is re-checked every 30s so the widget can show
 * whether the wallet qualifies for the discounted fee. The server remains the
 * source of truth for the fee actually charged on a quote. Polling runs through
 * usePoll so a hidden tab doesn't keep hitting the endpoint.
 */
export function useNestFeeTier(address: string | null | undefined): {
  feeTier: NestFeeTier | null;
  loading: boolean;
} {
  const [feeTier, setFeeTier] = useState<NestFeeTier | null>(null);
  const [loading, setLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    // Returned so a poll tick never aborts a slow load to start the same one.
    return fetchFeeTier(address ?? null, controller.signal)
      .then((t) => {
        if (!controller.signal.aborted) setFeeTier(t);
      })
      .catch(() => {
        /* keep last known tier on transient failure */
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
  }, [address]);

  // One immediate load (also fires on wallet change); the poll below owns the
  // 30s cadence.
  useEffect(() => {
    load();
    return () => abortRef.current?.abort();
  }, [load]);

  // Only poll on-chain holdings while a wallet is connected.
  usePoll(load, {
    intervalMs: REFRESH_INTERVAL_MS,
    immediate: false,
    enabled: !!address,
  });

  return { feeTier, loading };
}

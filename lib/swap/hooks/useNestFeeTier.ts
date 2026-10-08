"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { POLL_WEDGED_RUN_MS, usePoll } from "@/lib/hooks/usePoll";
import { fetchFeeTier } from "../client";
import type { NestFeeTier, NestFeeTierPerk } from "../types";

/** Refresh cadence for the wallet's $NEST valuation (ms). */
const REFRESH_INTERVAL_MS = 30_000;

/** Which wallet a loaded tier belongs to; addresses compare case-insensitively. */
function walletKey(address: string | null | undefined): string | null {
  return address ? address.toLowerCase() : null;
}

/**
 * Loads and periodically refreshes the connected wallet's treasury fee tier.
 *
 * The USD value of $NEST holdings is re-checked every 30s so the widget can show
 * whether the wallet qualifies for the discounted fee. The server remains the
 * source of truth for the fee actually charged on a quote. Polling runs through
 * usePoll so a hidden tab doesn't keep hitting the endpoint, and a tick never
 * aborts or stacks on a load that is already out for the same wallet.
 */
export function useNestFeeTier(address: string | null | undefined): {
  feeTier: NestFeeTier | null;
  /**
   * The last loaded tier ladder, whichever wallet it came with: the ladder is
   * the same for every wallet, so it stays available through a switch.
   */
  tiers: NestFeeTierPerk[] | null;
  loading: boolean;
} {
  // A loaded tier is kept with the wallet it was loaded for and returned only
  // while that wallet is the one connected. After a switch, the previous
  // wallet's tier (its name, fee and $NEST holdings) must not stand in for the
  // new wallet's while that load is out, nor for good if it fails; a transient
  // failure still keeps the last known tier for the same wallet.
  const [loaded, setLoaded] = useState<{ wallet: string | null; tier: NestFeeTier } | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // The load still out, and the wallet it is for. The mount and wallet-switch
  // loads run from the effect below, outside usePoll's in-flight record, so a
  // tick that lands while one is pending joins it here rather than aborting it
  // to start the same request again.
  const pendingRef = useRef<{
    address: string | null;
    promise: Promise<void>;
    startedAt: number;
  } | null>(null);

  const load = useCallback(() => {
    const key = address ?? null;
    const pending = pendingRef.current;
    // Never join an aborted load: the effect cleanup aborts on a wallet switch
    // or unmount, and an aborted load no longer writes. Nor one older than
    // usePoll's wedge ceiling: that one is presumed stuck, so it is aborted and
    // replaced below instead of being joined indefinitely.
    if (
      pending &&
      pending.address === key &&
      abortRef.current &&
      !abortRef.current.signal.aborted &&
      Date.now() - pending.startedAt < POLL_WEDGED_RUN_MS
    ) {
      return pending.promise;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    const promise = fetchFeeTier(key, controller.signal)
      .then((t) => {
        if (!controller.signal.aborted) setLoaded({ wallet: walletKey(key), tier: t });
      })
      .catch(() => {
        /* keep last known tier on transient failure */
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
        // Only ever retire our own entry: a newer load may have replaced it.
        if (pendingRef.current?.promise === promise) pendingRef.current = null;
      });
    pendingRef.current = { address: key, promise, startedAt: Date.now() };
    // Returned so usePoll sees a tick's load as in flight until it settles.
    return promise;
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

  const feeTier = loaded && loaded.wallet === walletKey(address) ? loaded.tier : null;
  return { feeTier, tiers: loaded?.tier.tiers ?? null, loading };
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import { usePoll } from "@/lib/hooks/usePoll";
import { advanceLiquidityTransaction, tokenDecimals, type LiquiditySuspicion } from "./actions";
import {
  clearStuckLiquidityTransaction,
  isLiquidityTransactionStuck,
  LIQUIDITY_TRANSACTION_EVENT,
  readLiquidityTransaction,
} from "./pending";
import {
  acknowledgeLiquidityTracking,
  NO_LIQUIDITY_TRACKING,
  nextLiquidityTracking,
  trackedLiquidityTransactions,
} from "./status";

/** How often a pending record is checked. usePoll keeps one check in flight and pauses in hidden tabs. */
const RECEIPT_POLL_MS = 3_000;

/**
 * Follows the owner's broadcast liquidity transaction across reloads and tabs.
 *
 * `pending` is the record that blocks sends, until a receipt, a replacement or a
 * clear ends it. `resolved` is an ended record this surface watched while it was
 * pending; one that ended before the surface opened is never reported again, and
 * `acknowledge` (called when the user starts another action or resets the form)
 * stops reporting the current one. `stuck` turns on once a pending record is
 * ten minutes old and past its own deadline (isLiquidityTransactionStuck), and
 * `clear` then lets the user end it by hand.
 *
 * Pass `poll: false` while the surface's own send is still waiting on its
 * receipt, which polls the same hash on its own.
 */
export function useLiquidityTransaction(owner: string | null, { poll = true }: { poll?: boolean } = {}) {
  const key = owner ? owner.toLowerCase() : null;
  const [tracking, setTracking] = useState(NO_LIQUIDITY_TRACKING);

  useEffect(() => {
    const sync = () =>
      setTracking((prev) => nextLiquidityTracking(prev, key, key ? readLiquidityTransaction(key) : null));
    sync();
    window.addEventListener(LIQUIDITY_TRANSACTION_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(LIQUIDITY_TRANSACTION_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, [key]);

  const { pending, resolved } = trackedLiquidityTransactions(tracking, key);
  const suspicion = useRef<LiquiditySuspicion | null>(null);
  const [stuckHash, setStuckHash] = useState<string | null>(null);

  usePoll(
    async () => {
      if (!key) return;
      const row = readLiquidityTransaction(key);
      if (row?.status !== "pending") return;
      const now = Date.now();
      // Before the reads, so a hung read RPC cannot hold back the way out.
      if (isLiquidityTransactionStuck(row, now)) setStuckHash(row.hash);
      suspicion.current = await advanceLiquidityTransaction(key, suspicion.current, now);
    },
    { intervalMs: RECEIPT_POLL_MS, enabled: pending != null && poll },
  );

  const pendingHash = pending?.hash ?? null;
  const clear = useCallback(() => {
    if (key && pendingHash) clearStuckLiquidityTransaction(key, pendingHash);
  }, [key, pendingHash]);
  const acknowledge = useCallback(() => setTracking(acknowledgeLiquidityTracking), []);

  return { pending, resolved, stuck: pending != null && stuckHash === pending.hash, clear, acknowledge };
}

/**
 * Disclosures and sends use the same on-chain decimals, not indexed guesses.
 *
 * `decimals` stays null until both reads succeed, which keeps the deposit button
 * disabled; `failed` says why it is disabled, and `retry` reads again (a failed
 * read is never cached).
 */
export function useLiquidityDecimals(tokenA?: string, tokenB?: string) {
  const [result, setResult] = useState<
    { key: string; a: number; b: number } | { key: string; failed: true } | null
  >(null);
  const [attempt, setAttempt] = useState(0);
  const key = `${tokenA?.toLowerCase()}:${tokenB?.toLowerCase()}`;
  useEffect(() => {
    let cancelled = false;
    if (tokenA && tokenB) {
      void Promise.all([tokenDecimals(tokenA as Address), tokenDecimals(tokenB as Address)])
        .then(([a, b]) => { if (!cancelled) setResult({ key, a, b }); })
        .catch(() => { if (!cancelled) setResult({ key, failed: true }); });
    }
    return () => { cancelled = true; };
  }, [tokenA, tokenB, key, attempt]);
  const retry = useCallback(() => {
    setResult(null);
    setAttempt((n) => n + 1);
  }, []);
  const current = result?.key === key ? result : null;
  return {
    decimals: current && "a" in current ? current : null,
    failed: current != null && "failed" in current,
    retry,
  };
}

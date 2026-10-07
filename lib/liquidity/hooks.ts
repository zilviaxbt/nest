"use client";

import { useEffect, useState } from "react";
import type { Address } from "viem";
import { liquidityTransactionStatus, tokenDecimals } from "./actions";
import {
  LIQUIDITY_TRANSACTION_EVENT,
  readLiquidityTransaction,
  writeLiquidityTransaction,
  type LiquidityTransaction,
} from "./pending";

/** Resumes a broadcast after reload; an unavailable receipt keeps sends disabled. */
export function useLiquidityTransaction(owner: string | null) {
  const [transaction, setTransaction] = useState<LiquidityTransaction | null>(null);
  useEffect(() => {
    let cancelled = false;
    const sync = () => setTransaction(owner ? readLiquidityTransaction(owner) : null);
    sync();
    window.addEventListener(LIQUIDITY_TRANSACTION_EVENT, sync);
    window.addEventListener("storage", sync);
    const poll = async () => {
      if (!owner) return;
      const row = readLiquidityTransaction(owner);
      if (row?.status !== "pending") return;
      const status = await liquidityTransactionStatus(row.hash);
      if (cancelled || status === "pending") return;
      // A different tab may have advanced the record while the RPC was running.
      if (readLiquidityTransaction(owner)?.hash === row.hash) {
        writeLiquidityTransaction({ ...row, status });
      }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener(LIQUIDITY_TRANSACTION_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, [owner]);
  return transaction?.owner === owner?.toLowerCase() ? transaction : null;
}

/** Disclosures and sends use the same on-chain decimals, not indexed guesses. */
export function useLiquidityDecimals(tokenA?: string, tokenB?: string) {
  const [result, setResult] = useState<{ key: string; a: number; b: number } | null>(null);
  const key = `${tokenA?.toLowerCase()}:${tokenB?.toLowerCase()}`;
  useEffect(() => {
    let cancelled = false;
    if (tokenA && tokenB) {
      void Promise.all([tokenDecimals(tokenA as Address), tokenDecimals(tokenB as Address)])
        .then(([a, b]) => { if (!cancelled) setResult({ key, a, b }); })
        .catch(() => { if (!cancelled) setResult(null); });
    }
    return () => { cancelled = true; };
  }, [tokenA, tokenB, key]);
  return result?.key === key ? result : null;
}

"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { fetchLiveBalances } from "../client";
import type { TokenRef } from "../types";

function balanceKey(chainId: number, address: string): string {
  return `${chainId}:${address.toLowerCase()}`;
}

/**
 * Live RPC balances for the tokens currently selected in the swap widget.
 *
 * Portfolio `/api/wallet-balances` is Blockscout-backed and can lag behind a
 * confirmed Uniswap swap. MAX / Balance in the widget must use chain state.
 */
export function useLiveSwapBalances(
  owner: string | null,
  tokenIn: TokenRef | null,
  tokenOut: TokenRef | null
) {
  const [byKey, setByKey] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(false);
  const [reloadIndex, setReloadIndex] = useState(0);

  const refresh = useCallback(() => setReloadIndex((i) => i + 1), []);

  const specsKey = useMemo(() => {
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const t of [tokenIn, tokenOut]) {
      if (!t?.address) continue;
      const key = balanceKey(t.chainId, t.address);
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    return keys.sort().join("|");
  }, [tokenIn, tokenOut]);

  useEffect(() => {
    if (!owner || !specsKey) {
      setByKey({});
      return;
    }
    const tokenSpecs = specsKey.split("|").map((key) => {
      const colon = key.indexOf(":");
      return {
        chainId: Number(key.slice(0, colon)),
        address: key.slice(colon + 1),
      };
    });

    const controller = new AbortController();
    setLoading(true);
    fetchLiveBalances(owner, tokenSpecs, controller.signal)
      .then((res) => {
        const map: Record<string, number> = {};
        for (const b of res.balances) {
          map[balanceKey(b.chainId, b.address)] = b.balance;
        }
        setByKey(map);
      })
      .catch(() => {
        /* leave prior live balances on failure */
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [owner, specsKey, reloadIndex]);

  const getBalance = useCallback(
    (token: TokenRef | null | undefined): number | undefined => {
      if (!token?.address) return undefined;
      const v = byKey[balanceKey(token.chainId, token.address)];
      return v === undefined ? undefined : v;
    },
    [byKey]
  );

  return { getBalance, refresh, loading };
}

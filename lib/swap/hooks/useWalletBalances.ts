"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ROBINHOOD_CHAIN_ID } from "../constants";
import type { TokenRef } from "../types";

interface RawBalance {
  assetId: string;
  symbol: string;
  balance: number;
  priceUsd?: number | null;
  valueUsd?: number | null;
  image?: string | null;
}

export interface WalletHolding {
  assetId: string;
  symbol: string;
  balance: number;
  priceUsd?: number;
  valueUsd?: number;
  image?: string | null;
}

export interface WalletBalances {
  /** balance lookup for a resolved token (Robinhood Chain only for now). */
  getBalance: (token: TokenRef | null) => number | undefined;
  /** USD price lookup keyed by asset id, when known. */
  getPriceUsd: (token: TokenRef | null) => number | undefined;
  /** All holdings with a positive balance, sorted by USD value desc. */
  holdings: WalletHolding[];
  loading: boolean;
  /** Force a re-fetch of balances (e.g. after a swap settles). */
  refresh: () => void;
}

/** Shared across hook instances so modal remounts don't flash empty. */
let balancesCache: {
  address: string;
  byAsset: Record<string, RawBalance>;
  at: number;
} | null = null;

const CACHE_TTL_MS = 60_000;

function cachedFor(address: string | null): Record<string, RawBalance> {
  if (!address || !balancesCache) return {};
  if (balancesCache.address !== address.toLowerCase()) return {};
  if (Date.now() - balancesCache.at > CACHE_TTL_MS) return {};
  return balancesCache.byAsset;
}

/**
 * Loads the connected wallet's Robinhood Chain balances from the existing
 * `/api/wallet-balances` endpoint (native + ERC-20). Ethereum balances are not
 * exposed by the backend today, so those return `undefined` rather than a
 * fabricated value.
 */
export function useWalletBalances(address: string | null): WalletBalances {
  const [byAsset, setByAsset] = useState<Record<string, RawBalance>>(() =>
    cachedFor(address)
  );
  const [loading, setLoading] = useState(false);
  // Bumped by refresh() to force the fetch effect to run again for the same
  // address (e.g. after a swap settles and the on-chain balance has changed).
  const [reloadIndex, setReloadIndex] = useState(0);

  const refresh = useCallback(() => setReloadIndex((i) => i + 1), []);

  // Keep local state in sync if address changes and cache already has data.
  useEffect(() => {
    if (!address) {
      setByAsset({});
      return;
    }
    const hit = cachedFor(address);
    if (Object.keys(hit).length > 0) setByAsset(hit);
  }, [address]);

  useEffect(() => {
    if (!address) {
      setByAsset({});
      return;
    }
    const controller = new AbortController();
    const addrKey = address.toLowerCase();
    const fresh = cachedFor(address);
    // Only show loading spinner when we have nothing to display yet.
    if (Object.keys(fresh).length === 0) setLoading(true);

    fetch(`/api/wallet-balances?address=${encodeURIComponent(address)}`, {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : { balances: [] }))
      .then((data: { balances?: RawBalance[] }) => {
        if (controller.signal.aborted) return;
        const map: Record<string, RawBalance> = {};
        for (const b of data.balances ?? []) {
          if (!b?.assetId) continue;
          map[b.assetId.toLowerCase()] = {
            ...b,
            balance: Number(b.balance),
          };
        }
        balancesCache = { address: addrKey, byAsset: map, at: Date.now() };
        setByAsset(map);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        console.warn("[useWalletBalances] fetch failed", err);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [address, reloadIndex]);

  const lookup = useCallback(
    (token: TokenRef | null): RawBalance | undefined => {
      if (!token || token.chainId !== ROBINHOOD_CHAIN_ID) return undefined;
      const key = token.isNative ? "native" : token.address.toLowerCase();
      return byAsset[key];
    },
    [byAsset]
  );

  const holdings = useMemo(() => {
    const list: WalletHolding[] = Object.values(byAsset)
      .filter((b) => Number.isFinite(Number(b.balance)) && Number(b.balance) > 0)
      .map((b) => {
        const balance = Number(b.balance);
        const priceUsd = b.priceUsd ?? undefined;
        const valueUsd =
          b.valueUsd != null && Number.isFinite(b.valueUsd) && b.valueUsd > 0
            ? b.valueUsd
            : priceUsd != null
              ? balance * priceUsd
              : undefined;
        return {
          assetId: b.assetId,
          symbol: b.symbol,
          balance,
          priceUsd,
          valueUsd,
          image: b.image ?? null,
        };
      });
    list.sort(
      (a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0) || b.balance - a.balance
    );
    return list;
  }, [byAsset]);

  return {
    getBalance: useCallback((t: TokenRef | null) => lookup(t)?.balance, [lookup]),
    getPriceUsd: useCallback(
      (t: TokenRef | null) => lookup(t)?.priceUsd ?? undefined,
      [lookup]
    ),
    holdings,
    loading,
    refresh,
  };
}

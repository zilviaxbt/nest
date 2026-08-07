"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ETHEREUM_CHAIN_ID, ROBINHOOD_CHAIN_ID } from "../constants";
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
  /** Chain the holding lives on (Robinhood Chain unless Ethereum was requested). */
  chainId: number;
  assetId: string;
  symbol: string;
  balance: number;
  priceUsd?: number;
  valueUsd?: number;
  image?: string | null;
}

export interface WalletBalances {
  /** balance lookup for a resolved token on any fetched chain. */
  getBalance: (token: TokenRef | null) => number | undefined;
  /** USD price lookup keyed by asset id, when known. */
  getPriceUsd: (token: TokenRef | null) => number | undefined;
  /** All holdings with a positive balance, sorted by USD value desc. */
  holdings: WalletHolding[];
  loading: boolean;
  /** Force a re-fetch of balances (e.g. after a swap settles). */
  refresh: () => void;
}

/** Map key: `${chainId}:native` or `${chainId}:${addressLower}`. */
function entryKey(chainId: number, assetId: string): string {
  return `${chainId}:${assetId.toLowerCase()}`;
}

/** Shared across hook instances so modal remounts don't flash empty.
 * Robinhood and Ethereum are cached independently — an instance that never
 * asked for Ethereum must not evict or block the one that did. */
let balancesCache: {
  address: string;
  byChainKey: Record<string, RawBalance & { chainId: number }>;
  fetchedChains: Set<number>;
  at: number;
} | null = null;

const CACHE_TTL_MS = 60_000;

/**
 * Epoch ms of the last successful balances payload for `address`, or null
 * when no fetch has landed (or the cache belongs to another wallet). Drives
 * the Nestfolio widget's data-age tick (docs/AURORA.md → trust chrome) — the
 * stamp is per-feed truth, so a stale/foreign cache reports nothing rather
 * than a borrowed timestamp.
 */
export function getWalletBalancesLastFetch(address: string | null | undefined): number | null {
  if (!address || !balancesCache) return null;
  if (balancesCache.address !== address.toLowerCase()) return null;
  return balancesCache.at;
}

function cachedFor(
  address: string | null,
  chains: number[]
): Record<string, RawBalance & { chainId: number }> {
  if (!address || !balancesCache) return {};
  if (balancesCache.address !== address.toLowerCase()) return {};
  if (Date.now() - balancesCache.at > CACHE_TTL_MS) return {};
  // Serve the cache only if it covers every requested chain.
  if (!chains.every((c) => balancesCache!.fetchedChains.has(c))) return {};
  const out: Record<string, RawBalance & { chainId: number }> = {};
  for (const [k, v] of Object.entries(balancesCache.byChainKey)) {
    if (chains.includes(v.chainId)) out[k] = v;
  }
  return out;
}

async function fetchChainBalances(
  address: string,
  chainId: number,
  signal: AbortSignal
): Promise<(RawBalance & { chainId: number })[]> {
  const qs = new URLSearchParams({ address });
  if (chainId === ETHEREUM_CHAIN_ID) qs.set("chainId", String(ETHEREUM_CHAIN_ID));
  const res = await fetch(`/api/wallet-balances?${qs.toString()}`, { signal });
  const data: { balances?: RawBalance[] } = res.ok ? await res.json() : { balances: [] };
  return (data.balances ?? [])
    .filter((b) => b?.assetId)
    .map((b) => ({ ...b, balance: Number(b.balance), chainId }));
}

/**
 * Loads the connected wallet's balances from `/api/wallet-balances`
 * (native + ERC-20, Blockscout-backed). Robinhood Chain always; pass
 * `includeEthereum` to ALSO load Ethereum-mainnet holdings (used by the swap
 * surfaces for cross-chain token autofill). Chains that were not requested
 * return `undefined` rather than a fabricated value.
 */
export function useWalletBalances(
  address: string | null,
  options?: { includeEthereum?: boolean }
): WalletBalances {
  const includeEthereum = options?.includeEthereum === true;
  const chains = useMemo(
    () =>
      includeEthereum ? [ROBINHOOD_CHAIN_ID, ETHEREUM_CHAIN_ID] : [ROBINHOOD_CHAIN_ID],
    [includeEthereum]
  );

  const [byKey, setByKey] = useState<Record<string, RawBalance & { chainId: number }>>(
    () => cachedFor(address, chains)
  );
  const [loading, setLoading] = useState(false);
  // Bumped by refresh() to force the fetch effect to run again for the same
  // address (e.g. after a swap settles and the on-chain balance has changed).
  const [reloadIndex, setReloadIndex] = useState(0);

  const refresh = useCallback(() => setReloadIndex((i) => i + 1), []);

  // Keep local state in sync if address changes and cache already has data.
  useEffect(() => {
    if (!address) {
      setByKey({});
      return;
    }
    const hit = cachedFor(address, chains);
    if (Object.keys(hit).length > 0) setByKey(hit);
  }, [address, chains]);

  useEffect(() => {
    if (!address) {
      setByKey({});
      return;
    }
    const controller = new AbortController();
    const addrKey = address.toLowerCase();
    const fresh = cachedFor(address, chains);
    // Only show loading spinner when we have nothing to display yet.
    if (Object.keys(fresh).length === 0) setLoading(true);

    Promise.all(
      chains.map((chainId) =>
        fetchChainBalances(address, chainId, controller.signal).catch((err: unknown) => {
          if (!controller.signal.aborted) {
            console.warn(`[useWalletBalances] chain ${chainId} fetch failed`, err);
          }
          return [] as (RawBalance & { chainId: number })[];
        })
      )
    )
      .then((perChain) => {
        if (controller.signal.aborted) return;
        const map: Record<string, RawBalance & { chainId: number }> = {};
        for (const list of perChain) {
          for (const b of list) map[entryKey(b.chainId, b.assetId)] = b;
        }
        // Merge into the shared cache without discarding chains another
        // instance fetched (e.g. Nestfolio's Robinhood-only view).
        const prior =
          balancesCache && balancesCache.address === addrKey ? balancesCache : null;
        const merged = { ...(prior?.byChainKey ?? {}) };
        for (const c of chains) {
          for (const key of Object.keys(merged)) {
            if (merged[key]!.chainId === c) delete merged[key];
          }
        }
        Object.assign(merged, map);
        const fetchedChains = new Set(prior?.fetchedChains ?? []);
        for (const c of chains) fetchedChains.add(c);
        balancesCache = { address: addrKey, byChainKey: merged, fetchedChains, at: Date.now() };
        setByKey(map);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [address, chains, reloadIndex]);

  const lookup = useCallback(
    (token: TokenRef | null): RawBalance | undefined => {
      if (!token || !chains.includes(token.chainId)) return undefined;
      return byKey[entryKey(token.chainId, token.isNative ? "native" : token.address)];
    },
    [byKey, chains]
  );

  const holdings = useMemo(() => {
    const list: WalletHolding[] = Object.values(byKey)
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
          chainId: b.chainId,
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
  }, [byKey]);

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

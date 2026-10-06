"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { usePoll } from "@/lib/hooks/usePoll";
import { useTokenImages } from "@/lib/token-image-cache";
import {
  buildNumbersStrip,
  buildPulseSplit,
  mergePositions,
  pickMovers,
  type BalanceInput,
  type DashboardPosition,
  type NftHoldingInput,
  type NumbersStrip,
  type PnlTokenInput,
  type PnlTotalsInput,
  type PulseSplit,
} from "@/lib/portfolio/dashboard";

/** One trader breakdown row as the BFF serves it (traders/[address]). */
export interface BreakdownRow extends PnlTokenInput {
  boughtUsd: number;
  soldUsd: number;
  tradeCount: number;
  pricedTradeCount: number;
  lastTs: number;
  primaryPool?: string | null;
}

export interface BreakdownTotals extends PnlTotalsInput {
  volumeUsd: number;
  tradeCount: number;
  tokenCount: number;
  winTokens: number;
  lossTokens: number;
  firstTs: number;
  lastTs: number;
}

export interface NestfolioData {
  loading: boolean;
  positions: DashboardPosition[];
  strip: NumbersStrip;
  movers: DashboardPosition[];
  pulse: PulseSplit;
  nfts: NftHoldingInput[];
  totals: BreakdownTotals | null;
  breakdownByToken: Map<string, BreakdownRow>;
  valueHistory: { time: number; value: number }[];
  /** Native/USD from the wallet's own native balance row; null when unknown. */
  ethUsd: number | null;
  balancesCount: number;
  refresh: () => void;
}

/** Epoch ms of the last successful balances payload (WidgetDataAge stamp). */
let lastFetchMs: number | null = null;
export function getNestfolioLastFetch(): number | null {
  return lastFetchMs;
}

const POLL_MS = 60_000;

/**
 * The Nestfolio dashboard's one data seam: balances (wallet truth), the
 * trader_pnl breakdown (leaderboard-grade PnL — the SAME numbers as the Top
 * Traders drill-down), the per-collection NFT rollup, the reconstructed
 * value chart, and 24h changes for held tokens. Every fetch keeps its last
 * good payload; the assemblers in lib/portfolio/dashboard do all the math.
 */
export function useNestfolio(address: string): NestfolioData {
  const [balances, setBalances] = useState<BalanceInput[]>([]);
  const [breakdown, setBreakdown] = useState<{ totals: BreakdownTotals; tokens: BreakdownRow[] } | null>(null);
  const [nfts, setNfts] = useState<NftHoldingInput[]>([]);
  const [valueHistory, setValueHistory] = useState<{ time: number; value: number }[]>([]);
  const [changesPct, setChangesPct] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  // Guards a stale in-flight refresh from clobbering a newer address's data.
  const addressRef = useRef(address);
  addressRef.current = address;

  const refresh = useCallback(() => {
    const a = address;
    const keep = <T,>(apply: (v: T) => void) => (v: T) => {
      if (addressRef.current === a) apply(v);
    };
    const settle = Promise.allSettled([
      fetch(`/api/wallet-balances?address=${encodeURIComponent(a)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then(
          keep((data: { balances?: BalanceInput[] } | null) => {
            if (data && Array.isArray(data.balances)) {
              setBalances(data.balances);
              lastFetchMs = Date.now();
            }
          }),
        ),
      fetch(`/api/traders/${encodeURIComponent(a.toLowerCase())}`)
        .then((r) => (r.ok ? r.json() : null))
        .then(
          keep((data: { breakdown?: { totals: BreakdownTotals; tokens: BreakdownRow[] } } | null) => {
            if (data?.breakdown && Array.isArray(data.breakdown.tokens)) {
              setBreakdown(data.breakdown);
            }
          }),
        ),
      fetch(`/api/explorer/addresses/${encodeURIComponent(a.toLowerCase())}/nft-holdings`)
        .then((r) => (r.ok ? r.json() : null))
        .then(
          keep((data: { holdings?: NftHoldingInput[] } | null) => {
            if (data && Array.isArray(data.holdings)) setNfts(data.holdings);
          }),
        ),
      fetch(`/api/wallet-pnl?address=${encodeURIComponent(a)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then(
          keep((data: { valueChart?: { time: number; value: number }[] } | null) => {
            if (data && Array.isArray(data.valueChart)) {
              setValueHistory(
                data.valueChart
                  .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.value) && p.value >= 0)
                  .sort((x, y) => x.time - y.time),
              );
            }
          }),
        ),
    ]);
    // Returned so usePoll sees the refresh as in flight until all four land.
    return settle.then(keep(() => setLoading(false)));
  }, [address]);

  usePoll(refresh, { intervalMs: POLL_MS, immediate: true });

  // 24h change per held token (percent from the BFF; the assemblers take
  // fractions). One bounded request per balances change.
  const changeIds = useMemo(
    () =>
      balances
        .map((b) => b.assetId)
        .filter((id) => /^0x[a-fA-F0-9]{40}$/.test(id))
        .slice(0, 200),
    [balances],
  );
  const changeKey = changeIds.join(",");
  const fetchChanges = useCallback(() => {
    if (!changeKey) return;
    return fetch(`/api/price-changes?ids=${encodeURIComponent(changeKey)}`)
      .then((r) => (r.ok ? r.json() : {}))
      .then((data: Record<string, number>) => {
        const next: Record<string, number> = {};
        for (const [k, v] of Object.entries(data ?? {})) {
          if (typeof v === "number" && Number.isFinite(v)) next[k.toLowerCase()] = v;
        }
        setChangesPct(next);
      })
      .catch(() => {});
  }, [changeKey]);
  usePoll(fetchChanges, { intervalMs: POLL_MS, immediate: true, enabled: changeIds.length > 0 });

  // Image enrichment via the shared cache (logos are immortal there).
  const images = useTokenImages(useMemo(() => balances.map((b) => b.assetId), [balances]));

  return useMemo(() => {
    const withImages = balances.map((b) => ({
      ...b,
      image: b.image ?? images[b.assetId]?.image ?? null,
    }));
    const changesFraction: Record<string, number | null> = {};
    for (const [k, v] of Object.entries(changesPct)) changesFraction[k] = v / 100;
    const tokens = breakdown?.tokens ?? [];
    const positions = mergePositions(withImages, tokens, changesFraction);
    const native = balances.find((b) => b.assetId === "native");
    const ethUsd = typeof native?.priceUsd === "number" && native.priceUsd > 0 ? native.priceUsd : null;
    const totals = breakdown?.totals ?? null;
    const strip = buildNumbersStrip(positions, nfts, totals, ethUsd);
    return {
      loading,
      positions,
      strip,
      movers: pickMovers(positions, 6),
      pulse: buildPulseSplit(strip),
      nfts,
      totals,
      breakdownByToken: new Map(tokens.map((t) => [t.token.toLowerCase(), t])),
      valueHistory,
      ethUsd,
      balancesCount: balances.length,
      refresh,
    };
  }, [balances, breakdown, nfts, valueHistory, changesPct, images, loading, refresh]);
}

"use client";

import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { PairMarketPanel, type PairActivity, type PairStats } from "@/components/pair/PairMarketPanel";
import {
  formatDeltaAmount,
  formatTimeAgo,
  formatUsdCompactMicro,
  formatUsdPrice,
  toFiniteNumber,
} from "@/lib/format";
import { formatNumber, tokenDisplayName } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
import type { Pool } from "@/lib/types";
import type { Candle } from "@/lib/types";
import type { Trade } from "@/lib/types";
import { shouldReversePair, invertCandles } from "@/lib/pair-reverse";
import {
  buildWalletTradeMeta,
  formatImpactBps,
  isRoutedSwap,
  priceImpactVsSpot,
  tradeSizeTier,
  traderWallet,
  walletTags,
  tradeRowKey,
  dedupeTrades,
} from "@/lib/trade-display";
import { nestWalletHref } from "@/lib/nest-url";
import { usePoll } from "@/lib/hooks/usePoll";
import { useFavorites } from "@/lib/hooks/useFavorites";
import { ROBINHOOD_CHAIN_ID } from "@/lib/swap/constants";
import {
  SwapFlowBar,
  DEFAULT_FLOW_WINDOW_MS,
  type FlowWindowMs,
} from "@/components/live-feed/SwapFlowBar";
import { useChat } from "@/lib/chat/context";
import { EXPLORER_BASE } from "@/lib/explorer/links";

const PriceChart = dynamic(
  () => import("@/components/chart/PriceChart").then((m) => m.PriceChart),
  {
    ssr: false,
    loading: () => <div className="h-[360px] w-full motion-safe:animate-pulse rounded-lg bg-muted/20" />,
  },
);

const SwapClient = dynamic(
  () => import("@/app/swap/SwapClient").then((m) => m.SwapClient),
  {
    ssr: false,
    loading: () => <div className="h-[320px] w-full motion-safe:animate-pulse rounded-lg bg-muted/20" />,
  },
);

const ChartInsightsPanel = dynamic(
  () =>
    import("@/components/mynest/ChartInsightsPanel").then((m) => m.ChartInsightsPanel),
  {
    ssr: false,
    loading: () => <div className="h-[280px] w-full motion-safe:animate-pulse rounded-lg bg-muted/20" />,
  },
);

const BubbleMapPanel = dynamic(
  () =>
    import("@/components/explorer/graph/BubbleMapPanel").then((m) => m.BubbleMapPanel),
  {
    ssr: false,
    loading: () => <div className="h-[460px] w-full motion-safe:animate-pulse rounded-lg bg-muted/20" />,
  },
);

const explorerBase =
  EXPLORER_BASE;

/** Live refresh intervals for the pair detail page (ms). */
const PAIR_LIVE_MS = {
  trades: 5_000,
  candles: 10_000,
  activity: 15_000,
  pool: 15_000,
  priceChange: 30_000,
  ageTick: 5_000,
} as const;

type PairDetailClientProps = {
  pool: Pool;
  poolAddress: string;
  /** When true, omit the pair page header (used on token detail pages). */
  embedded?: boolean;
  /**
   * When embedded, still render a compact pair-controls bar (Reverse, Fee,
   * Pool/token address copies) so token pages get the same options as the
   * standalone pair page. Off for the small My Nest dashboard chart widgets.
   */
  showPairControls?: boolean;
  /**
   * Compact mode for dashboard widgets (My Nest): shorter chart, and the heavy
   * bottom swaps/holders table and floating chat button are omitted so the
   * widget stays small alongside other widgets.
   */
  compact?: boolean;
  /**
   * In compact mode, render the tabbed insights panel (holders, whales,
   * distribution, safety, links) under the market panel. Used by the single
   * chart widget to fill its taller right column; off for the 4-up grid.
   */
  showInsights?: boolean;
  /**
   * In compact mode, render a toggle that collapses the right-hand token
   * overview column so the chart expands to fill its space. Used by the
   * multi-chart grid / page.
   */
  overviewCollapsible?: boolean;
  /**
   * In compact mode, stack the chart on top and the market panel below (both
   * full width) instead of side-by-side, and let the container scroll. Used by
   * the narrow 2×2 multi-chart grid cells where a side panel would be clipped.
   */
  stacked?: boolean;
  /**
   * When false, every live poller for this pair pauses (used for offscreen
   * multi-chart tiles). Initial data loads on the first flip to true.
   */
  live?: boolean;
  /**
   * Multiplier applied to the live-refresh intervals. The multi-chart desk
   * slows its tiles down as the grid grows past 9 lanes.
   */
  pollScale?: number;
  /** Override which token address to load holders for (token detail pages). */
  holdersTokenAddress?: string;
  /** Optional base-token metadata (token detail pages). */
  baseTokenInfo?: {
    assetId?: string;
    supply?: string | null;
    decimals?: number | null;
    holders?: number | null;
  };
};

const INTERVALS = ["1m", "5m", "15m", "1h", "4h", "1d"] as const;

const TAG_STYLES: Record<string, string> = {
  Top: "bg-amber-500/15 text-amber-400 border-amber-500/25",
  New: "bg-sky-500/15 text-sky-400 border-sky-500/25",
  Repeat: "bg-muted/80 text-muted-foreground border-border",
  Router: "bg-violet-500/15 text-violet-400 border-violet-500/25",
};

/** Small copy button */
function CopyBtn({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = useCallback(() => {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }, [text]);
  return (
    <button
      onClick={copy}
      className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[10px] font-mono text-muted-foreground transition-colors hover:text-primary hover:border-primary/40"
      title={`Copy ${label}`}
    >
      {copied ? (
        <svg className="h-3 w-3 text-green-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="20 6 9 17 4 12" /></svg>
      ) : (
        <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
      )}
      <span>{label}</span>
    </button>
  );
}

type HolderRow = {
  address: string;
  balance: number;
  percentage: number | null;
  is_contract: boolean;
};

export function PairDetailClient({
  pool: initialPool,
  poolAddress,
  embedded = false,
  showPairControls = false,
  compact = false,
  showInsights = false,
  overviewCollapsible = false,
  stacked = false,
  live = true,
  pollScale = 1,
  holdersTokenAddress: holdersTokenOverride,
  baseTokenInfo,
}: PairDetailClientProps) {
  const { setPairRoom } = useChat();
  const [pool, setPool] = useState(initialPool);
  const { isFavorite, toggleFavorite } = useFavorites();
  const favorited = isFavorite(pool.pool_name);
  const [candles, setCandles] = useState<Candle[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [candleInterval, setCandleInterval] = useState<(typeof INTERVALS)[number]>("1h");
  const [loadingCandles, setLoadingCandles] = useState(true);
  const [loadingTrades, setLoadingTrades] = useState(true);
  const [chartHeight, setChartHeight] = useState(stacked ? 300 : compact ? 400 : 800);
  const [change24h, setChange24h] = useState<number | null>(null);
  const [bottomTab, setBottomTab] = useState<"swaps" | "traders" | "holders" | "nests">("swaps");
  const [topTraders, setTopTraders] = useState<
    Array<{
      trader: string;
      buyVolumeUsd: number;
      sellVolumeUsd: number;
      totalVolumeUsd: number;
      buyCount: number;
      sellCount: number;
      netNative: number;
    }>
  >([]);
  const [loadingTraders, setLoadingTraders] = useState(false);
  const [flowWindowMs, setFlowWindowMs] = useState<FlowWindowMs>(DEFAULT_FLOW_WINDOW_MS);
  // Multi-chart / stacked cells start collapsed so the market panel doesn't
  // shove neighboring charts down the page.
  const [overviewCollapsed, setOverviewCollapsed] = useState(
    () => stacked || overviewCollapsible
  );
  const [holders, setHolders] = useState<HolderRow[]>([]);
  const [loadingHolders, setLoadingHolders] = useState(false);
  const [holderCount, setHolderCount] = useState<number | null>(null);
  const [activity, setActivity] = useState<PairActivity | null>(null);
  const [stats, setStats] = useState<PairStats | null>(null);
  const [flashTradeKeys, setFlashTradeKeys] = useState<Set<string>>(new Set());
  const [, setAgeTick] = useState(0);

  const tradesFirstLoad = useRef(true);
  const knownTradeKeys = useRef<Set<string>>(new Set());
  const candlesFirstLoad = useRef(true);

  useEffect(() => {
    setPool(initialPool);
    tradesFirstLoad.current = true;
    knownTradeKeys.current = new Set();
    candlesFirstLoad.current = true;
    setTrades([]);
    setCandles([]);
    setLoadingTrades(true);
    setLoadingCandles(true);
  }, [initialPool, poolAddress]);

  // Horizontal drag-to-resize for the chart box
  const chartBoxRef = useRef<HTMLDivElement>(null);
  const hDragRef = useRef<HTMLDivElement>(null);
  // Auto-fit: match the chart height to the right-hand info column's own height
  // (capped by its max-h), so switching insight tabs keeps the chart filled.
  // Columns are decoupled (items-start) so the info column height never depends
  // on the chart — that avoids the stretch feedback loop.
  const infoColRef = useRef<HTMLDivElement>(null);
  const chartHeightRef = useRef(chartHeight);
  chartHeightRef.current = chartHeight;
  useEffect(() => {
    const handle = hDragRef.current;
    if (!handle) return;
    let startX = 0;
    let startW = 0;
    let dragging = false;

    const onMouseMove = (e: MouseEvent) => {
      if (!dragging) return;
      e.preventDefault();
      const newW = Math.max(300, startW + (e.clientX - startX));
      if (chartBoxRef.current) chartBoxRef.current.style.flex = `0 0 ${newW}px`;
      // Tell the chart to re-measure its container width
      window.dispatchEvent(new Event("resize"));
    };

    const onMouseUp = () => {
      if (!dragging) return;
      dragging = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    const onMouseDown = (e: MouseEvent) => {
      e.preventDefault();
      dragging = true;
      startX = e.clientX;
      startW = chartBoxRef.current?.offsetWidth ?? 600;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    };

    handle.addEventListener("mousedown", onMouseDown);
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    return () => {
      handle.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
    };
  }, []);

  // Match the chart height to the right-hand info column (Overview / Safety /
  // Links / Holders / Whales). The column's natural content height is measured
  // from an inner wrapper (independent of the chart), so switching tabs resizes
  // the chart to fit without leaving empty space. Desktop (lg+) only; the
  // compact My Nest widget already fills via flex.
  useEffect(() => {
    if (compact) return;
    const info = infoColRef.current;
    const chartBox = chartBoxRef.current;
    if (!info || !chartBox || typeof ResizeObserver === "undefined") return;
    const mq = window.matchMedia("(min-width: 1024px)");
    const apply = () => {
      if (!mq.matches) return;
      // Chart chrome outside the canvas (header + padding). The info column's
      // clientHeight is its visible box (capped by max-h), independent of the
      // chart, so this converges without feeding back.
      const overhead = chartBox.offsetHeight - chartHeightRef.current;
      const target = Math.max(360, info.clientHeight - overhead);
      setChartHeight((h) => (Math.abs(h - target) > 2 ? target : h));
    };
    const ro = new ResizeObserver(apply);
    ro.observe(info);
    apply();
    mq.addEventListener("change", apply);
    return () => {
      ro.disconnect();
      mq.removeEventListener("change", apply);
    };
  }, [compact]);

  // In stacked multi-chart cells, size the canvas to the cell when the token
  // overview is collapsed so the chart fills the lane instead of a fixed 300px.
  useEffect(() => {
    if (!stacked || !compact) return;
    const chartBox = chartBoxRef.current;
    if (!chartBox || typeof ResizeObserver === "undefined") return;
    const apply = () => {
      if (!overviewCollapsed) {
        setChartHeight((h) => (h === 220 ? h : 220));
        return;
      }
      // Header (~36px) + padding (~8px) around the canvas.
      const target = Math.max(140, chartBox.clientHeight - 44);
      setChartHeight((h) => (Math.abs(h - target) > 2 ? target : h));
    };
    const ro = new ResizeObserver(apply);
    ro.observe(chartBox);
    apply();
    return () => ro.disconnect();
  }, [stacked, compact, overviewCollapsed]);

  // Newest loaded candle time, kept in a ref so fetchCandles' identity doesn't
  // churn with every candle update (usePoll reads the latest via cbRef anyway).
  const lastCandleTimeRef = useRef<number | null>(null);
  useEffect(() => {
    lastCandleTimeRef.current =
      candles.length > 0 ? candles[candles.length - 1]!.time : null;
  }, [candles]);

  const fetchCandles = useCallback(async () => {
    try {
      const firstLoad = candlesFirstLoad.current;
      const sinceTime = firstLoad ? null : lastCandleTimeRef.current;
      if (firstLoad) setLoadingCandles(true);
      // First paint uses the cached BFF path (no live=1) for the full window;
      // subsequent polls go live and fetch incrementally from the last known
      // candle (the still-forming bar refreshes too) instead of re-downloading
      // 1,000 candles every tick.
      const params = firstLoad
        ? "&limit=1000"
        : sinceTime != null
          ? `&limit=1000&from=${sinceTime}&live=1`
          : "&limit=1000&live=1";
      const r = await fetch(
        `/api/candles?pool=${encodeURIComponent(pool.pool_name)}&interval=${candleInterval}${params}`,
        firstLoad ? undefined : { cache: "no-store" },
      );
      if (r.ok) {
        const data = await r.json();
        if (Array.isArray(data)) {
          if (sinceTime != null) {
            if (data.length > 0) {
              // Merge like loadOlderCandles — fresh fetch wins per bucket.
              setCandles((prev) => {
                const byT = new Map<number, (typeof prev)[number]>();
                for (const c of prev) byT.set(c.time, c);
                for (const c of data) byT.set(c.time, c);
                return [...byT.values()].sort((a, b) => a.time - b.time);
              });
            }
          } else {
            setCandles(data);
          }
        }
      }
    } catch {
      /* ignore */
    } finally {
      setLoadingCandles(false);
      candlesFirstLoad.current = false;
    }
  }, [pool.pool_name, candleInterval]);

  const loadOlderCandles = useCallback(async () => {
    if (candles.length === 0) return;
    const oldest = candles[0]!.time;
    try {
      const r = await fetch(
        `/api/candles?pool=${encodeURIComponent(pool.pool_name)}&interval=${candleInterval}&limit=500&to=${oldest - 1}`,
      );
      if (!r.ok) return;
      const data = await r.json();
      if (!Array.isArray(data) || data.length === 0) return;
      setCandles((prev) => {
        const byT = new Map<number, (typeof prev)[number]>();
        for (const c of data) byT.set(c.time, c);
        for (const c of prev) byT.set(c.time, c);
        return [...byT.values()].sort((a, b) => a.time - b.time);
      });
    } catch {
      /* ignore */
    }
  }, [candles, pool.pool_name, candleInterval]);

  const fetchTrades = useCallback(async () => {
    try {
      if (tradesFirstLoad.current) setLoadingTrades(true);
      const r = await fetch(`/api/pair/${poolAddress}/trades?limit=200`, { cache: "no-store" });
      if (!r.ok) return;
      const data = await r.json();
      if (!Array.isArray(data)) return;
      const rows = dedupeTrades(data);

      if (!tradesFirstLoad.current) {
        const newFlash = new Set<string>();
        for (const t of rows) {
          const k = tradeRowKey(t);
          if (!knownTradeKeys.current.has(k)) newFlash.add(k);
        }
        if (newFlash.size > 0) {
          setFlashTradeKeys(newFlash);
          setTimeout(() => setFlashTradeKeys(new Set()), 1200);
        }
      }

      knownTradeKeys.current = new Set(rows.map(tradeRowKey));
      tradesFirstLoad.current = false;
      setTrades(rows);
    } catch {
      /* ignore */
    } finally {
      setLoadingTrades(false);
    }
  }, [poolAddress]);

  const fetchActivity = useCallback(async () => {
    try {
      const r = await fetch(`/api/pair/${poolAddress}/activity`, { cache: "no-store" });
      if (r.ok) setActivity(await r.json());
    } catch {
      /* ignore */
    }
  }, [poolAddress]);

  const fetchStats = useCallback(async () => {
    try {
      const r = await fetch(`/api/pair/${poolAddress}/stats`, { cache: "no-store" });
      if (r.ok) setStats(await r.json());
    } catch {
      /* ignore */
    }
  }, [poolAddress]);

  const fetchPool = useCallback(async () => {
    try {
      const r = await fetch(`/api/pair/${poolAddress}?live=1`, { cache: "no-store" });
      if (r.ok) {
        const data = await r.json();
        if (data?.pool_name) setPool(data);
      }
    } catch {
      /* ignore */
    }
  }, [poolAddress]);

  useEffect(() => {
    candlesFirstLoad.current = true;
  }, [pool.pool_name, candleInterval]);

  // Multi-chart desks stretch the cadence as the grid grows (pollScale ≥ 1).
  const scaleMs = (ms: number) => Math.round(ms * pollScale);

  // Candles load immediately on mount, pool/interval switch, or tile reveal —
  // waiting for the poll timer would leave the chart skeleton up for a full
  // tick. Declared after the first-load reset above so it sees the flag.
  useEffect(() => {
    if (live) void fetchCandles();
  }, [fetchCandles, live]);

  usePoll(fetchCandles, {
    intervalMs: scaleMs(PAIR_LIVE_MS.candles),
    immediate: false,
    enabled: live,
  });
  usePoll(fetchTrades, { intervalMs: scaleMs(PAIR_LIVE_MS.trades), enabled: live });
  usePoll(fetchActivity, { intervalMs: scaleMs(PAIR_LIVE_MS.activity), enabled: live });
  usePoll(fetchStats, { intervalMs: scaleMs(PAIR_LIVE_MS.activity), enabled: live });
  usePoll(fetchPool, { intervalMs: scaleMs(PAIR_LIVE_MS.pool), enabled: live });

  // Project token for holders = non-quote side (token0 in our DexScreener mapping).
  const holdersTokenAddress =
    holdersTokenOverride ??
    pool.token0_asset_id ??
    (pool.token0.startsWith("0x") ? pool.token0 : null);

  // Show the tabbed insights panel (Overview / Safety / Links / Holders / Whales)
  // on full pages and the single chart widget; not in the multi-chart grid cells.
  const showMarketInsights = (!compact || showInsights) && !!holdersTokenAddress;

  // Collapsible right-hand overview (compact multi-chart usage). When collapsed
  // the chart column expands to fill the freed width.
  const canToggleOverview = compact && overviewCollapsible;
  const overviewHidden = canToggleOverview && overviewCollapsed;
  const toggleOverview = useCallback(() => {
    setOverviewCollapsed((c) => !c);
    // Let the chart re-measure once the new layout settles.
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }, []);

  useEffect(() => {
    if (bottomTab !== "traders") return;
    let cancelled = false;
    setLoadingTraders(true);
    fetch(`/api/pair/${poolAddress}/top-traders?limit=50&sort=volume`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !Array.isArray(data)) return;
        setTopTraders(data);
      })
      .catch(() => {
        if (!cancelled) setTopTraders([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingTraders(false);
      });
    return () => {
      cancelled = true;
    };
  }, [bottomTab, poolAddress]);

  useEffect(() => {
    if (bottomTab !== "holders" || !holdersTokenAddress) return;
    let cancelled = false;
    setLoadingHolders(true);
    fetch(
      `/api/token/${encodeURIComponent(holdersTokenAddress)}/holders?limit=50`
    )
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (data: {
          holders?: HolderRow[];
          holder_count?: number | null;
        } | null) => {
          if (cancelled || !data) return;
          setHolders(Array.isArray(data.holders) ? data.holders : []);
          setHolderCount(
            typeof data.holder_count === "number" ? data.holder_count : null
          );
        }
      )
      .catch(() => {
        if (!cancelled) {
          setHolders([]);
          setHolderCount(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingHolders(false);
      });
    return () => {
      cancelled = true;
    };
  }, [bottomTab, holdersTokenAddress]);

  // Shared global token image cache
  const pairAssetIds = useMemo(() => {
    const toAssetId = (raw: string) => raw.replace(/\$/g, "/");
    // Extract asset IDs from pool_name as a reliable fallback.
    // pool_name format: "token0$path/token1$path/fee"
    const poolParts = pool.pool_name.split("/");
    const fromPoolName0 = poolParts[0] ? toAssetId(poolParts[0]) : null;
    const fromPoolName1 = poolParts[1] ? toAssetId(poolParts[1]) : null;
    // token0/token1 from overview may be display names (e.g. "MoonLauncher")
    // so only use them if they contain '$' (indicating a full token path)
    const fromField0 = pool.token0.includes("$") ? toAssetId(pool.token0) : null;
    const fromField1 = pool.token1.includes("$") ? toAssetId(pool.token1) : null;
    const id0 = pool.token0_asset_id || fromField0 || fromPoolName0;
    const id1 = pool.token1_asset_id || fromField1 || fromPoolName1;
    return [id0, id1].filter(Boolean) as string[];
  }, [pool.pool_name, pool.token0, pool.token1, pool.token0_asset_id, pool.token1_asset_id]);
  const tokenImages = useTokenImages(pairAssetIds);

  // ── Pair reversal: auto-reverse when token0 is the quote side, manual toggle ──
  const rawSymbol0 = tokenDisplayName(pool.token0);
  const rawSymbol1 = tokenDisplayName(pool.token1);
  const autoReverse = shouldReversePair(rawSymbol0, rawSymbol1);
  const [manualFlip, setManualFlip] = useState(false);
  const reversed = manualFlip ? !autoReverse : autoReverse;

  const symbol0 = reversed ? rawSymbol1 : rawSymbol0;
  const symbol1 = reversed ? rawSymbol0 : rawSymbol1;
  const rawPrice = toFiniteNumber(pool.price_token1_per_token0);
  const price = reversed && rawPrice != null && rawPrice > 0 ? 1 / rawPrice : rawPrice;
  const feePct =
    pool.fee == null ? null : (pool.fee / 10000).toFixed(pool.fee % 1000 === 0 ? 1 : 2);
  // Use the same reliable asset ID derivation as pairAssetIds
  const rawAssetId0 = pairAssetIds[0] ?? pool.token0.replace(/\$/g, "/");
  const rawAssetId1 = pairAssetIds[1] ?? pool.token1.replace(/\$/g, "/");
  const assetId0 = reversed ? rawAssetId1 : rawAssetId0;
  const assetId1 = reversed ? rawAssetId0 : rawAssetId1;
  const rawImg0 = pool.token0_image || tokenImages[rawAssetId0]?.image || null;
  const rawImg1 = pool.token1_image || tokenImages[rawAssetId1]?.image || null;
  const img0 = reversed ? rawImg1 : rawImg0;
  const img1 = reversed ? rawImg0 : rawImg1;

  useEffect(() => {
    if (compact) return;
    setPairRoom({ id: poolAddress, label: `${symbol0} / ${symbol1}` });
    return () => setPairRoom(null);
  }, [compact, poolAddress, setPairRoom, symbol0, symbol1]);

  const spotUsd = useMemo(() => {
    const poolExt = pool as { price_usd?: string | number | null };
    let usd = toFiniteNumber(poolExt.price_usd);
    if ((usd == null || usd <= 0) && price != null && price > 0) {
      const quoteUsd = tokenImages[assetId1]?.price_usd ?? null;
      if (quoteUsd != null && quoteUsd > 0) usd = price * quoteUsd;
    }
    if (usd == null || usd <= 0) {
      usd = tokenImages[assetId0]?.price_usd ?? null;
    }
    return usd != null && usd > 0 ? usd : null;
  }, [pool, price, tokenImages, assetId0, assetId1]);

  const walletMeta = useMemo(() => buildWalletTradeMeta(trades), [trades]);

  const fetchPriceChange = useCallback(async () => {
    try {
      const r = await fetch(`/api/price-changes?ids=${encodeURIComponent(assetId0)}`, {
        cache: "no-store",
      });
      if (!r.ok) return;
      const data = (await r.json()) as Record<string, number>;
      const val = Object.values(data)[0];
      if (typeof val === "number") setChange24h(val);
    } catch {
      /* ignore */
    }
  }, [assetId0]);

  usePoll(fetchPriceChange, {
    intervalMs: scaleMs(PAIR_LIVE_MS.priceChange),
    enabled: live,
  });
  // Age tick is render-only (no network) — gate by visibility but don't scale.
  usePoll(() => setAgeTick((n) => n + 1), {
    intervalMs: PAIR_LIVE_MS.ageTick,
    immediate: false,
    enabled: live && bottomTab === "swaps",
  });

  // Shared pair controls (Favorite / Reverse / Fee / address copies) reused by
  // the standalone pair-page header and the embedded token-page controls bar.
  const pairControls = (
    <>
      <button
        type="button"
        onClick={() => toggleFavorite(pool.pool_name)}
        className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-medium transition-colors ${
          favorited
            ? "border-amber-500/40 bg-amber-500/10 text-amber-400 hover:border-amber-500/60"
            : "border-border text-muted-foreground hover:text-amber-400 hover:border-amber-500/40"
        }`}
        title={favorited ? "Remove from favorites" : "Add to favorites"}
        aria-label={favorited ? "Remove from favorites" : "Add to favorites"}
        aria-pressed={favorited}
      >
        <svg
          className="h-3.5 w-3.5"
          viewBox="0 0 24 24"
          fill={favorited ? "currentColor" : "none"}
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
        </svg>
        <span>{favorited ? "Favorited" : "Favorite"}</span>
      </button>
      <button
        type="button"
        onClick={() => setManualFlip((f) => !f)}
        className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[10px] text-muted-foreground transition-colors hover:text-primary hover:border-primary/40"
        title="Reverse pair direction"
      >
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M7 16V4m0 0L3 8m4-4l4 4M17 8v12m0 0l4-4m-4 4l-4-4" />
        </svg>
        <span>Reverse</span>
      </button>
      {feePct !== null && (
        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
          Fee {feePct}%
        </span>
      )}
      {pool.pool_hash && (
        <CopyBtn text={pool.pool_hash} label={`Pool ${pool.pool_hash.slice(0, 8)}…`} />
      )}
      <CopyBtn text={tokenImages[assetId0]?.asset_address || assetId0} label={`${symbol0} Address`} />
      <CopyBtn text={tokenImages[assetId1]?.asset_address || assetId1} label={`${symbol1} Address`} />
    </>
  );

  return (
    <div className={compact ? "flex h-full min-h-0 flex-col" : "space-y-4"}>
      {!embedded && (
        <div className="flex flex-wrap items-center gap-3">
          <Link href="/screener" className="text-muted-foreground hover:text-primary text-sm transition-colors">
            ← Nest Screener
          </Link>
          <h1 className="text-xl font-bold">
            {symbol0} / {symbol1}
          </h1>
          {pairControls}
        </div>
      )}

      {embedded && showPairControls && (
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm font-semibold text-foreground">
            {symbol0} / {symbol1}
          </span>
          {pairControls}
        </div>
      )}

      {/* Chart + Info panel — side by side, or stacked (narrow multi cells) */}
      <div
        className={
          stacked
            ? `flex min-h-0 flex-1 flex-col gap-2 ${
                overviewHidden ? "overflow-hidden" : "overflow-y-auto"
              }`
            : `flex gap-0 flex-col lg:flex-row ${compact ? "min-h-0 flex-1 lg:items-stretch" : "lg:items-start"}`
        }
      >
        {/* Chart card + horizontal drag handle */}
        <div
          ref={chartBoxRef}
          className={`flex min-w-0 ${
            stacked
              ? overviewHidden
                ? "w-full min-h-0 flex-1"
                : "w-full shrink-0"
              : ""
          } ${compact ? "min-h-0" : ""}`}
          style={stacked ? undefined : { flex: overviewHidden ? "1 1 0%" : compact ? "0 0 75%" : "1 1 0%" }}
        >
          <div
            className={`flex-1 min-w-0 rounded-lg border border-border bg-card ${
              compact ? "flex min-h-0 flex-col overflow-hidden" : ""
            }`}
          >
            <div className="flex shrink-0 items-center justify-between px-3 py-2 border-b border-border">
              <span className="text-xs font-medium text-muted-foreground">Price chart</span>
              <div className="flex items-center gap-1">
                {INTERVALS.map((i) => (
                  <button
                    key={i}
                    type="button"
                    onClick={() => setCandleInterval(i)}
                    className={`rgl-no-drag rounded px-2 py-0.5 text-[10px] font-medium transition-colors ${
                      candleInterval === i
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {i.toUpperCase()}
                  </button>
                ))}
                {canToggleOverview ? (
                  <button
                    type="button"
                    onClick={toggleOverview}
                    className={
                      stacked
                        ? "rgl-no-drag ml-1 inline-flex h-6 items-center gap-1 rounded-xl bg-primary px-2.5 text-[10px] font-semibold text-primary-foreground transition-opacity hover:opacity-90"
                        : `rgl-no-drag ml-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                            overviewHidden
                              ? "text-muted-foreground/70 hover:bg-muted hover:text-foreground"
                              : "bg-primary/15 text-primary hover:bg-primary/25"
                          }`
                    }
                    title={overviewHidden ? "Show token info" : "Hide token info"}
                    aria-label={overviewHidden ? "Show token info" : "Hide token info"}
                    aria-pressed={!overviewHidden}
                  >
                    {stacked ? (
                      <>
                        Info
                        <svg
                          className={`h-3 w-3 transition-transform ${overviewHidden ? "" : "rotate-180"}`}
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden
                        >
                          <path d="M6 9l6 6 6-6" />
                        </svg>
                      </>
                    ) : (
                      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="3" y="4" width="18" height="16" rx="2" />
                        <line x1="15" y1="4" x2="15" y2="20" />
                        {overviewHidden ? (
                          <path d="M9 9l3 3-3 3" />
                        ) : (
                          <path d="M12 9l-3 3 3 3" />
                        )}
                      </svg>
                    )}
                  </button>
                ) : null}
              </div>
            </div>
            <div className="p-1 shrink-0">
              {loadingCandles ? (
                <div className="motion-safe:animate-pulse rounded bg-muted/30" style={{ height: chartHeight }} />
              ) : (
                <PriceChart
                  data={reversed ? invertCandles(candles) : candles}
                  height={chartHeight}
                  onHeightChange={setChartHeight}
                  onNeedOlder={loadOlderCandles}
                />
              )}
            </div>

            {/* Compact mode: recent trades fill the space under the chart
                (omitted in stacked multi cells, where the panel sits below). */}
            {compact && !stacked ? (
              <div className="flex min-h-0 flex-1 flex-col border-t border-border">
                <div className="flex shrink-0 items-center justify-between px-3 py-1.5">
                  <span className="text-[11px] font-semibold text-foreground">Recent trades</span>
                  <span className="relative flex h-1.5 w-1.5">
                    <span className="absolute inline-flex h-full w-full motion-safe:animate-ping rounded-full bg-green-400 opacity-75" />
                    <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-green-500" />
                  </span>
                </div>
                <div className="min-h-[140px] flex-1 overflow-y-auto">
                  {loadingTrades ? (
                    <div className="h-24 motion-safe:animate-pulse bg-muted/20" />
                  ) : trades.length === 0 ? (
                    <p className="px-3 py-4 text-center text-[11px] text-muted-foreground">No recent trades</p>
                  ) : (
                    <table className="w-full text-[11px]">
                      <thead className="sticky top-0 bg-card">
                        <tr className="border-b border-border text-[9px] uppercase tracking-wider text-muted-foreground">
                          <th className="px-2 py-1.5 text-left font-medium">Age</th>
                          <th className="px-2 py-1.5 text-left font-medium">Type</th>
                          <th className="px-2 py-1.5 text-right font-medium">USD</th>
                          <th className="px-2 py-1.5 text-right font-medium">{symbol0}</th>
                          <th className="px-2 py-1.5 text-right font-medium">Price</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/30">
                        {trades.slice(0, 40).map((t, i) => {
                          const rawAmt0 = toFiniteNumber(t.swap_token_0_amt);
                          const rawAmt1 = toFiniteNumber(t.swap_token_1_amt);
                          const baseAmt = reversed ? rawAmt1 : rawAmt0;
                          const isBuy =
                            t.tx_subtype === "buy" || t.tx_subtype === "sell"
                              ? t.tx_subtype === "buy"
                              : baseAmt != null && baseAmt > 0;
                          const usd = toFiniteNumber(t.usd_volume);
                          let priceUsd = toFiniteNumber(t.price_usd);
                          if (priceUsd == null && usd != null && baseAmt != null) {
                            const baseAbs = Math.abs(baseAmt);
                            if (baseAbs > 0) priceUsd = usd / baseAbs;
                          }
                          const amt0 = reversed ? rawAmt1 : rawAmt0;
                          return (
                            <tr key={tradeRowKey(t) || `${t.tx_number}-${i}`} className="hover:bg-muted/30">
                              <td className="whitespace-nowrap px-2 py-1 text-muted-foreground">
                                {t.created_at ? formatTimeAgo(t.created_at) : "—"}
                              </td>
                              <td className="px-2 py-1">
                                <span className={`font-medium ${isBuy ? "text-green-400" : "text-red-400"}`}>
                                  {isBuy ? "Buy" : "Sell"}
                                </span>
                              </td>
                              <td className="whitespace-nowrap px-2 py-1 text-right tabular-nums text-foreground">
                                {usd != null ? formatUsdCompactMicro(usd) : "—"}
                              </td>
                              <td className="whitespace-nowrap px-2 py-1 text-right tabular-nums text-foreground">
                                {formatDeltaAmount(amt0)}
                              </td>
                              <td
                                className={`whitespace-nowrap px-2 py-1 text-right tabular-nums font-medium ${
                                  isBuy ? "text-green-400" : "text-red-400"
                                }`}
                              >
                                {formatUsdPrice(priceUsd)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            ) : null}
          </div>
          {/* Horizontal drag handle (not shown when stacked) */}
          <div
            ref={hDragRef}
            className={`${stacked || overviewHidden ? "hidden" : "hidden lg:flex"} w-2 cursor-col-resize items-center justify-center hover:bg-primary/20 transition-colors`}
            title="Drag to resize horizontally"
          >
            <div className="h-10 w-[2px] rounded-full bg-muted-foreground/30" />
          </div>
        </div>

        {/* Market stats (+ Nest Swap on full pair/token pages) */}
        <div
          ref={infoColRef}
          className={`${overviewHidden ? "hidden" : ""} ${
            stacked
              ? "w-full shrink-0"
              : compact
              ? showMarketInsights
                ? "flex min-h-0 min-w-[280px] flex-1 flex-col overflow-hidden"
                : "min-w-[280px] flex-1 overflow-y-auto"
              : "flex w-full flex-col gap-3 lg:w-[400px] lg:shrink-0 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto"
          }`}
        >
          {!compact &&
          (() => {
            // Prefill the swap output with the token being viewed. Prefer the
            // explicit page token (token pages), then the displayed base token's
            // resolved contract, then the raw base asset id — first valid wins.
            const isAddr = (v?: string | null): v is string =>
              !!v && /^0x[a-fA-F0-9]{40}$/.test(v.trim());
            const outAddr = [
              baseTokenInfo?.assetId,
              tokenImages[assetId0]?.asset_address,
              assetId0,
            ]
              .map((c) => c?.trim())
              .find(isAddr);
            return (
              <SwapClient
                initialTokenOut={
                  outAddr ? { chainId: ROBINHOOD_CHAIN_ID, address: outAddr } : undefined
                }
              />
            );
          })()}
          {(() => {
            const marketPanel = (
              <PairMarketPanel
                pool={pool}
                symbol0={symbol0}
                symbol1={symbol1}
                assetId0={assetId0}
                assetId1={assetId1}
                img0={img0}
                img1={img1}
                priceNative={price}
                change24h={change24h}
                candles={candles}
                activity={activity}
                stats={stats}
                tokenImages={tokenImages}
                baseTokenInfo={baseTokenInfo}
                feePct={feePct}
                onOpenHolders={() => setBottomTab("holders")}
              />
            );
            // On full pages (and the single chart widget), the market stats
            // become the default "Overview" tab of the insights panel so the
            // familiar data stays front-and-center with the extra tabs alongside.
            // Elsewhere (e.g. the multi-chart grid) show the panel on its own.
            if (!showMarketInsights || !holdersTokenAddress) return marketPanel;
            return (
              <ChartInsightsPanel
                overview={marketPanel}
                fill={compact}
                tokenAddress={holdersTokenAddress}
                poolAddress={poolAddress}
                pairHash={pool.pool_hash}
                symbol={symbol0}
                tvlUsd={toFiniteNumber(pool.tvl_usd)}
                volume24hUsd={toFiniteNumber(pool.volume_24h_usd)}
                reversed={reversed}
              />
            );
          })()}
        </div>
      </div>

      {/* Recent Swaps / Top Holders tabs */}
      {!compact && (
      <div className="rounded-lg border border-border bg-card">
        <div className="flex items-center justify-between px-4 py-0 border-b border-border">
          <div className="flex items-center gap-0">
            <button
              onClick={() => setBottomTab("swaps")}
              className={`px-4 py-2.5 text-sm font-bold transition-colors relative ${
                bottomTab === "swaps"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Recent Swaps
              {bottomTab === "swaps" && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-primary rounded-t" />
              )}
            </button>
            <button
              onClick={() => setBottomTab("traders")}
              className={`px-4 py-2.5 text-sm font-bold transition-colors relative ${
                bottomTab === "traders"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Top Traders
              {bottomTab === "traders" && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-primary rounded-t" />
              )}
            </button>
            <button
              onClick={() => setBottomTab("holders")}
              className={`px-4 py-2.5 text-sm font-bold transition-colors relative ${
                bottomTab === "holders"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Top Holders
              {bottomTab === "holders" && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-primary rounded-t" />
              )}
            </button>
            <button
              onClick={() => setBottomTab("nests")}
              className={`px-4 py-2.5 text-sm font-bold transition-colors relative ${
                bottomTab === "nests"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Nests
              {bottomTab === "nests" && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-primary rounded-t" />
              )}
            </button>
          </div>
          <div className="flex items-center gap-1.5 py-2.5 pr-1">
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full motion-safe:animate-ping rounded-full bg-green-400 opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-green-500" />
            </span>
            <span className="text-[10px] text-muted-foreground">Live</span>
          </div>
        </div>

        {/* ─── Swaps tab content ─── */}
        {bottomTab === "swaps" && (
          <div>
            {/* Buy/sell flow for this token over a selectable window */}
            <div className="px-4 pt-3">
              <SwapFlowBar
                trades={trades}
                windowMs={flowWindowMs}
                onWindowChange={setFlowWindowMs}
                reversed={reversed}
              />
            </div>
            <div className="overflow-x-auto">
            {loadingTrades ? (
              <div className="h-48 motion-safe:animate-pulse bg-muted/30" />
            ) : trades.length === 0 ? (
              <p className="text-muted-foreground text-sm p-4">No swaps found.</p>
            ) : (
              <table className="screener-table w-full text-xs">
                <thead>
                  <tr className="border-b border-border text-muted-foreground text-[10px] uppercase tracking-wider">
                    <th className="px-3 py-2.5 text-left font-medium">Age</th>
                    <th className="px-3 py-2.5 text-left font-medium">Type</th>
                    <th className="px-3 py-2.5 text-center font-medium" title="Trade size tier">Size</th>
                    <th className="px-3 py-2.5 text-right font-medium">USD</th>
                    <th className="px-3 py-2.5 text-right font-medium">{symbol0}</th>
                    <th className="px-3 py-2.5 text-right font-medium">{symbol1}</th>
                    <th className="px-3 py-2.5 text-right font-medium">Price</th>
                    <th className="px-3 py-2.5 text-right font-medium" title="Execution vs spot">Impact</th>
                    <th className="px-3 py-2.5 text-left font-medium">Wallet</th>
                    <th className="px-3 py-2.5 text-right font-medium">Block</th>
                    <th className="px-3 py-2.5 text-right font-medium">Tx</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/40">
                  {trades.slice(0, 50).map((t, i) => {
                    const rawAmt0 = toFiniteNumber(t.swap_token_0_amt);
                    const rawAmt1 = toFiniteNumber(t.swap_token_1_amt);
                    const amt0 = reversed ? rawAmt1 : rawAmt0;
                    const amt1 = reversed ? rawAmt0 : rawAmt1;
                    // Amounts are trader-centric: +base = received (buy), -base = sold.
                    const baseAmt = reversed ? rawAmt1 : rawAmt0;
                    const isBuy =
                      t.tx_subtype === "buy" || t.tx_subtype === "sell"
                        ? t.tx_subtype === "buy"
                        : baseAmt != null && baseAmt > 0;
                    const usd = toFiniteNumber(t.usd_volume);
                    let priceUsd = toFiniteNumber(t.price_usd);
                    if (priceUsd == null && usd != null && baseAmt != null) {
                      const baseAbs = Math.abs(baseAmt);
                      if (baseAbs > 0) priceUsd = usd / baseAbs;
                    }
                    const sizeTier = tradeSizeTier(usd);
                    const impact = priceImpactVsSpot(priceUsd, spotUsd, isBuy);
                    const routed = isRoutedSwap(t);
                    const wallet = traderWallet(t);
                    const meta = wallet ? walletMeta.get(wallet.toLowerCase()) : undefined;
                    const tags = walletTags(meta, routed);
                    const txHash = t.tx_number ?? "";
                    const txShort = txHash.length > 12
                      ? `${txHash.slice(0, 6)}…${txHash.slice(-4)}`
                      : txHash;
                    const txUrl = explorerBase && txHash
                      ? `${explorerBase}/tx/${encodeURIComponent(txHash)}`
                      : null;
                    const walletShort =
                      wallet.length > 12
                        ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}`
                        : wallet;
                    const walletUrl =
                      explorerBase && wallet
                        ? `${explorerBase}/address/${encodeURIComponent(wallet)}`
                        : null;
                    const blockNum = t.block_number ?? null;
                    const blockUrl =
                      explorerBase && blockNum != null
                        ? `${explorerBase}/block/${blockNum}`
                        : null;
                    const rowKey = tradeRowKey(t);
                    const isNewTrade = flashTradeKeys.has(rowKey);
                    return (
                      <tr key={rowKey || `${txHash}-${i}`} className={isNewTrade ? "animate-trade-flash" : ""}>
                        <td className="px-3 py-2.5 text-muted-foreground whitespace-nowrap">
                          {t.created_at ? formatTimeAgo(t.created_at) : "—"}
                        </td>
                        <td className="px-3 py-2.5">
                          <span className={`inline-flex items-center gap-1 font-medium ${isBuy ? "text-green-400" : "text-red-400"}`}>
                            <span className={`inline-block h-1.5 w-1.5 rounded-full ${isBuy ? "bg-green-400" : "bg-red-400"}`} />
                            {isBuy ? "Buy" : "Sell"}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-center whitespace-nowrap">
                          {sizeTier ? (
                            <span className="text-sm" title={`${sizeTier.label} (≥$${sizeTier.minUsd.toLocaleString()})`}>
                              {sizeTier.emoji}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums font-medium text-foreground whitespace-nowrap">
                          {usd != null ? formatUsdCompactMicro(usd) : "—"}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-foreground whitespace-nowrap">
                          {formatDeltaAmount(amt0)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-foreground whitespace-nowrap">
                          {formatDeltaAmount(amt1)}
                        </td>
                        <td className={`px-3 py-2.5 text-right tabular-nums font-medium whitespace-nowrap ${isBuy ? "text-green-400" : "text-red-400"}`}>
                          {formatUsdPrice(priceUsd)}
                        </td>
                        <td
                          className={`px-3 py-2.5 text-right tabular-nums whitespace-nowrap text-[11px] ${
                            impact == null
                              ? "text-muted-foreground"
                              : impact.unfavorable
                                ? "text-red-400/90"
                                : "text-green-400/90"
                          }`}
                          title={spotUsd != null ? `vs spot ${formatUsdPrice(spotUsd)}` : undefined}
                        >
                          {formatImpactBps(impact)}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          {wallet ? (
                            <div className="inline-flex items-center gap-1.5">
                              {walletUrl ? (
                                <a
                                  href={walletUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="font-mono text-primary/80 hover:text-primary hover:underline"
                                  title={wallet}
                                >
                                  {walletShort}
                                </a>
                              ) : (
                                <span className="font-mono text-foreground" title={wallet}>
                                  {walletShort}
                                </span>
                              )}
                              <button
                                onClick={() => navigator.clipboard.writeText(wallet)}
                                className="text-muted-foreground/40 hover:text-primary transition-colors shrink-0"
                                title="Copy wallet address"
                              >
                                <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                  <rect x="9" y="9" width="13" height="13" rx="2" />
                                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                                </svg>
                              </button>
                              <Link
                                href={nestWalletHref(wallet, { pair: poolAddress, token: assetId0 })}
                                className="inline-flex shrink-0 items-center rounded border border-primary/25 bg-primary/5 px-1.5 py-0.5 text-[9px] font-semibold text-primary transition-colors hover:border-primary/40 hover:bg-primary/10"
                                title="View wallet cluster in Nest bubble map"
                              >
                                Visit Nest
                              </Link>
                              {tags.map((tag) => (
                                <span
                                  key={tag}
                                  className={`shrink-0 rounded border px-1 py-px text-[9px] font-medium leading-tight ${TAG_STYLES[tag] ?? TAG_STYLES.Repeat}`}
                                >
                                  {tag}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                          {blockNum != null ? (
                            blockUrl ? (
                              <a
                                href={blockUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="font-mono text-primary/80 hover:text-primary hover:underline"
                              >
                                {blockNum.toLocaleString()}
                              </a>
                            ) : (
                              <span className="font-mono text-muted-foreground">{blockNum.toLocaleString()}</span>
                            )
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1.5 justify-end">
                            {txUrl ? (
                              <a
                                href={txUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="font-mono text-primary/80 hover:text-primary hover:underline transition-colors"
                                title={txHash}
                              >
                                {txShort}
                              </a>
                            ) : (
                              <span className="font-mono text-muted-foreground" title={txHash}>
                                {txShort}
                              </span>
                            )}
                            <button
                              onClick={() => navigator.clipboard.writeText(txHash)}
                              className="text-muted-foreground/40 hover:text-primary transition-colors shrink-0"
                              title="Copy transaction hash"
                            >
                              <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            </div>
          </div>
        )}

        {/* ─── Top Traders tab content ─── */}
        {bottomTab === "traders" && (
          <div className="overflow-x-auto">
            {loadingTraders ? (
              <div className="h-48 motion-safe:animate-pulse bg-muted/30" />
            ) : topTraders.length === 0 ? (
              <p className="text-muted-foreground text-sm p-4">
                No trader stats yet — rollup backfill may still be running.
              </p>
            ) : (
              <table className="screener-table w-full text-xs">
                <thead>
                  <tr className="border-b border-border text-muted-foreground text-[10px] uppercase tracking-wider">
                    <th className="px-4 py-2.5 text-left font-medium">#</th>
                    <th className="px-4 py-2.5 text-left font-medium">Trader</th>
                    <th className="px-4 py-2.5 text-right font-medium">Bought</th>
                    <th className="px-4 py-2.5 text-right font-medium">Sold</th>
                    <th className="px-4 py-2.5 text-right font-medium">Volume</th>
                    <th className="px-4 py-2.5 text-right font-medium">Txns</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/40">
                  {topTraders.map((t, i) => {
                    const short =
                      t.trader.length > 12
                        ? `${t.trader.slice(0, 6)}…${t.trader.slice(-4)}`
                        : t.trader;
                    return (
                      <tr key={t.trader} className="hover:bg-muted/20">
                        <td className="px-4 py-2.5 text-muted-foreground">{i + 1}</td>
                        <td className="px-4 py-2.5 font-mono">
                          <a
                            href={`/nestmaps?address=${encodeURIComponent(t.trader)}`}
                            className="text-primary hover:underline"
                          >
                            {short}
                          </a>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-emerald-500">
                          {formatUsdCompactMicro(t.buyVolumeUsd)}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-red-500">
                          {formatUsdCompactMicro(t.sellVolumeUsd)}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums font-medium">
                          {formatUsdCompactMicro(t.totalVolumeUsd)}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-muted-foreground">
                          {t.buyCount + t.sellCount}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}

        {/* ─── Top Holders tab content ─── */}
        {bottomTab === "holders" && (
          <div className="overflow-x-auto">
            {!holdersTokenAddress ? (
              <p className="text-muted-foreground text-sm p-4">
                Token address unavailable for this pair.
              </p>
            ) : loadingHolders ? (
              <div className="h-48 motion-safe:animate-pulse bg-muted/30" />
            ) : holders.length === 0 ? (
              <p className="text-muted-foreground text-sm p-4">
                No holders found.
              </p>
            ) : (
              <>
                {holderCount != null && (
                  <div className="px-4 py-2 border-b border-border/50 text-[11px] text-muted-foreground">
                    {holderCount.toLocaleString()} holders · showing top{" "}
                    {holders.length}
                  </div>
                )}
                <table className="screener-table w-full text-xs">
                  <thead>
                    <tr className="border-b border-border text-muted-foreground text-[10px] uppercase tracking-wider">
                      <th className="px-4 py-2.5 text-left font-medium">#</th>
                      <th className="px-4 py-2.5 text-left font-medium">
                        Address
                      </th>
                      <th className="px-4 py-2.5 text-right font-medium">
                        Balance
                      </th>
                      <th className="px-4 py-2.5 text-right font-medium">
                        % Supply
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/40">
                    {holders.map((h, i) => {
                      const short =
                        h.address.length > 12
                          ? `${h.address.slice(0, 6)}…${h.address.slice(-4)}`
                          : h.address;
                      const addrUrl = explorerBase
                        ? `${explorerBase}/address/${encodeURIComponent(h.address)}`
                        : null;
                      return (
                        <tr key={h.address}>
                          <td className="px-4 py-2.5 text-muted-foreground tabular-nums">
                            {i + 1}
                          </td>
                          <td className="px-4 py-2.5">
                            <div className="inline-flex items-center gap-1.5">
                              {addrUrl ? (
                                <a
                                  href={addrUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="font-mono text-primary/80 hover:text-primary hover:underline"
                                  title={h.address}
                                >
                                  {short}
                                </a>
                              ) : (
                                <span
                                  className="font-mono text-foreground"
                                  title={h.address}
                                >
                                  {short}
                                </span>
                              )}
                              {h.is_contract && (
                                <span className="text-[9px] uppercase tracking-wide text-muted-foreground border border-border rounded px-1 py-px">
                                  Contract
                                </span>
                              )}
                              <button
                                onClick={() =>
                                  navigator.clipboard.writeText(h.address)
                                }
                                className="text-muted-foreground/40 hover:text-primary transition-colors shrink-0"
                                title="Copy address"
                              >
                                <svg
                                  className="h-3 w-3"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="2"
                                >
                                  <rect
                                    x="9"
                                    y="9"
                                    width="13"
                                    height="13"
                                    rx="2"
                                  />
                                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                                </svg>
                              </button>
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums text-foreground whitespace-nowrap">
                            {formatNumber(h.balance)}{" "}
                            <span className="text-muted-foreground text-[10px]">
                              {rawSymbol0}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums text-foreground">
                            {h.percentage != null
                              ? `${h.percentage.toFixed(2)}%`
                              : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </>
            )}
          </div>
        )}

        {/* ─── Nests (bubble maps) ─── */}
        {bottomTab === "nests" && (
          <div className="p-4">
            {holdersTokenAddress ? (
              <BubbleMapPanel address={holdersTokenAddress} initialGraph={null} height={460} />
            ) : (
              <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
                <div className="flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary">
                  <svg className="h-7 w-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <circle cx="7" cy="8" r="3" />
                    <circle cx="17" cy="7" r="2.5" />
                    <circle cx="12" cy="16" r="4" />
                    <circle cx="19" cy="15" r="2" />
                  </svg>
                </div>
                <div>
                  <p className="text-sm font-semibold text-foreground">Nests</p>
                  <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                    Bubble maps for {symbol0} holder clusters are unavailable for this pair.
                  </p>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
      )}

    </div>
  );
}

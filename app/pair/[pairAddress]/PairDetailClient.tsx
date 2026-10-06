"use client";

import { createPortal } from "react-dom";
import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import type { CSSProperties } from "react";
import dynamic from "next/dynamic";
import Image from "next/image";
import Link from "next/link";
import { PairMarketPanel, type PairActivity, type PairStats } from "@/components/pair/PairMarketPanel";
import { ShareCardDialog } from "@/components/pair/ShareCardDialog";
import { CreateAlertDialog } from "@/components/alerts/CreateAlertDialog";
import { copyText } from "@/lib/clipboard";
import {
  formatDeltaAmount,
  formatTimeAgo,
  formatUsdCompact,
  formatUsdCompactMicro,
  formatUsdPrice,
  toFiniteNumber,
  tokenAccentTriple,
} from "@/lib/format";
import { deltaCell, EM_DASH } from "@/lib/market-format";
import { guardedTokenAccent } from "@/lib/token-accent";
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
import { POLL_WEDGED_RUN_MS, usePoll } from "@/lib/hooks/usePoll";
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
    loading: () => <div className="skeleton h-[360px] w-full rounded-lg" />,
  },
);

const SwapClient = dynamic(
  () => import("@/app/swap/SwapClient").then((m) => m.SwapClient),
  {
    ssr: false,
    loading: () => <div className="skeleton h-[320px] w-full rounded-lg" />,
  },
);

const ChartInsightsPanel = dynamic(
  () =>
    import("@/components/mynest/ChartInsightsPanel").then((m) => m.ChartInsightsPanel),
  {
    ssr: false,
    loading: () => <div className="skeleton h-[280px] w-full rounded-lg" />,
  },
);

const BubbleMapPanel = dynamic(
  () =>
    import("@/components/explorer/graph/BubbleMapPanel").then((m) => m.BubbleMapPanel),
  {
    ssr: false,
    loading: () => <div className="skeleton h-[460px] w-full rounded-lg" />,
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
   * When embedded, still render the full pair masthead (identity, 44px mono
   * price + ladder delta, BUY/SELL, pair-control chips) so token pages share
   * the standalone pair page's masthead grammar without forking it. Off for
   * the small My Nest dashboard chart widgets.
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

/** Wallet-tag chips — token-voiced furniture: gold = repeat whale, primary =
 * first-seen; the rest stay muted (the word is the differentiator). */
const TAG_STYLES: Record<string, string> = {
  Top: "bg-gold/[0.12] text-gold border-gold/25",
  New: "bg-primary/[0.10] text-primary border-primary/25",
  Repeat: "bg-muted/60 text-muted-foreground border-border",
  Router: "bg-muted/60 text-muted-foreground border-border",
};

/** Trades feed freshness budget — past this the age tick reads "stale". */
const TRADES_FRESH_BUDGET_MS = 30_000;

/** Data-age tick for the trades feed (docs/AURORA.md → trust chrome): the
 * counting tick IS the liveness proof — nothing pulses. */
function TradesAgeTick({ fetchedAt }: { fetchedAt: number | null }) {
  if (fetchedAt == null) return null;
  const ageMs = Math.max(0, Date.now() - fetchedAt);
  const stale = ageMs > TRADES_FRESH_BUDGET_MS;
  return (
    <span
      className={`num text-[9px] ${stale ? "text-destructive" : "text-muted-foreground"}`}
      title={stale ? "Feed older than 30s" : "Seconds since the last trades payload"}
    >
      {stale ? "stale" : `${Math.round(ageMs / 1000)}s`}
    </span>
  );
}

/** Small copy chip — interactive chip grammar, mono (addresses are market voice). */
function CopyBtn({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = useCallback(() => {
    void copyText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }, [text]);
  return (
    <button
      onClick={copy}
      className="inline-flex h-6 items-center gap-1 rounded border border-border bg-card/60 px-2 font-mono text-[11px] text-muted-foreground transition-colors duration-150 hover:border-foreground/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      title={`Copy ${label}`}
    >
      {copied ? (
        <svg className="h-3 w-3 text-success" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="20 6 9 17 4 12" /></svg>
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
  // Fullscreen chart takeover (owner ask, mobile-first but available
  // everywhere): a CSS overlay portaled to <body>, NOT the Fullscreen API --
  // iOS Safari does not allow element fullscreen, and .page-enter's
  // fill-mode:both keeps a transform on the page wrapper forever, which makes
  // the wrapper the containing block for ANY fixed descendant. The portal is
  // load-bearing, not a nicety.
  const [chartFull, setChartFull] = useState(false);
  const [chartFullH, setChartFullH] = useState(480);
  const chartFullBodyRef = useRef<HTMLDivElement | null>(null);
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
  // Timestamp of the last trades payload — drives the feed's data-age tick.
  const [tradesAt, setTradesAt] = useState<number | null>(null);
  // BUY/SELL masthead buttons re-seed the swap widget's direction.
  const [swapSide, setSwapSide] = useState<"buy" | "sell">("buy");
  // Masthead "Share" action (Wave 6 share cards).
  const [shareOpen, setShareOpen] = useState(false);
  // Masthead "Create alert" — in-place dialog so the chart stays visible.
  const [alertOpen, setAlertOpen] = useState(false);
  const swapPanelRef = useRef<HTMLDivElement>(null);

  const tradesFirstLoad = useRef(true);
  const knownTradeKeys = useRef<Set<string>>(new Set());
  const candlesFirstLoad = useRef(true);
  // Generation stamp for the live fetchers. Bumped on a pair or interval
  // switch so a still-in-flight reply for the previous pool/interval bails
  // before writing — without it a slow 1m incremental candles poll can land
  // after the 1h full fetch and merge wrong-interval bars into the series,
  // which later polls (fetching from the newest bar time) never repair.
  const fetchGen = useRef(0);

  useEffect(() => {
    fetchGen.current += 1;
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

  // While fullscreen: size the canvas to the measured body (rotation-proof --
  // resize fires on orientation change), close on Escape, freeze page scroll.
  useEffect(() => {
    if (!chartFull) return;
    const measure = () => {
      const el = chartFullBodyRef.current;
      if (el) setChartFullH(Math.max(160, el.clientHeight - 8));
    };
    const raf = requestAnimationFrame(measure);
    window.addEventListener("resize", measure);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setChartFull(false);
    };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", measure);
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [chartFull]);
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

  const readCandles = useCallback(async () => {
    const gen = fetchGen.current;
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
        if (gen !== fetchGen.current) return;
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
      if (gen === fetchGen.current) {
        setLoadingCandles(false);
        candlesFirstLoad.current = false;
      }
    }
  }, [pool.pool_name, candleInterval]);

  // One candles read per generation. The reveal effect below calls
  // fetchCandles directly, outside usePoll's in-flight record, so a tile
  // scrolling in and out (or a reveal landing beside a poll tick) used to
  // stack another uncached live=1 read; now it joins the read already out. A
  // pool/interval switch bumps fetchGen, so it still starts a fresh read at
  // once, and a read older than usePoll's wedge ceiling isn't joined, so one
  // that never settles can't freeze the chart.
  const candlesInFlight = useRef<{ gen: number; p: Promise<void>; startedAt: number } | null>(
    null,
  );
  const fetchCandles = useCallback((): Promise<void> => {
    const pending = candlesInFlight.current;
    if (
      pending &&
      pending.gen === fetchGen.current &&
      Date.now() - pending.startedAt < POLL_WEDGED_RUN_MS
    ) {
      return pending.p;
    }
    const entry = { gen: fetchGen.current, p: readCandles(), startedAt: Date.now() };
    candlesInFlight.current = entry;
    void entry.p.finally(() => {
      // Only ever retire our own entry: a newer read may have replaced it.
      if (candlesInFlight.current === entry) candlesInFlight.current = null;
    });
    return entry.p;
  }, [readCandles]);

  const loadOlderCandles = useCallback(async () => {
    if (candles.length === 0) return;
    const oldest = candles[0]!.time;
    const gen = fetchGen.current;
    try {
      const r = await fetch(
        `/api/candles?pool=${encodeURIComponent(pool.pool_name)}&interval=${candleInterval}&limit=500&to=${oldest - 1}`,
      );
      if (!r.ok) return;
      const data = await r.json();
      if (gen !== fetchGen.current) return;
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
    const gen = fetchGen.current;
    try {
      if (tradesFirstLoad.current) setLoadingTrades(true);
      const r = await fetch(`/api/pair/${poolAddress}/trades?limit=200`, { cache: "no-store" });
      if (!r.ok) return;
      const data = await r.json();
      if (gen !== fetchGen.current) return;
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
      setTradesAt(Date.now());
    } catch {
      /* ignore */
    } finally {
      if (gen === fetchGen.current) setLoadingTrades(false);
    }
  }, [poolAddress]);

  const fetchActivity = useCallback(async () => {
    const gen = fetchGen.current;
    try {
      const r = await fetch(`/api/pair/${poolAddress}/activity`, { cache: "no-store" });
      if (!r.ok) return;
      const data = await r.json();
      if (gen === fetchGen.current) setActivity(data);
    } catch {
      /* ignore */
    }
  }, [poolAddress]);

  const fetchStats = useCallback(async () => {
    const gen = fetchGen.current;
    try {
      const r = await fetch(`/api/pair/${poolAddress}/stats`, { cache: "no-store" });
      if (!r.ok) return;
      const data = await r.json();
      if (gen === fetchGen.current) setStats(data);
    } catch {
      /* ignore */
    }
  }, [poolAddress]);

  const fetchPool = useCallback(async () => {
    const gen = fetchGen.current;
    try {
      const r = await fetch(`/api/pair/${poolAddress}?live=1`, { cache: "no-store" });
      if (r.ok) {
        const data = await r.json();
        if (gen !== fetchGen.current) return;
        if (data?.pool_name) setPool(data);
      }
    } catch {
      /* ignore */
    }
  }, [poolAddress]);

  useEffect(() => {
    fetchGen.current += 1;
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
    // token0/token1 from overview may be display names (e.g. "Wrapped Ether")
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

  // ── Aurora Wave 2: token-accent governance + masthead derivations ──
  // The governed accent (accentGuard: symbol hue must keep ≥25° from the
  // theme's positive/negative hues, else var(--primary)) is set inline as
  // --token-accent on the page root. Exactly three surfaces consume it:
  // the masthead symbol underline, the base-token avatar ring, and the
  // chart's last-price line. Nothing else may.
  const tokenAccent = guardedTokenAccent(tokenAccentTriple(symbol0));

  // Masthead 24h delta — prefer the backend stats window, fall back to the
  // price-change poll (same order the market panel uses).
  const masthead24hPct =
    stats?.windows?.h24?.priceChange != null
      ? stats.windows.h24.priceChange * 100
      : change24h;
  const mastheadDelta = deltaCell(masthead24hPct);

  // Share-card stats — real data only: a window the backend hasn't produced
  // is omitted from the card, never faked (the grid just narrows).
  const shareStats = useMemo(() => {
    const out: Array<{ label: string; value: string }> = [];
    const tvl = toFiniteNumber(pool.tvl_usd);
    if (tvl != null && tvl > 0) out.push({ label: "TVL", value: formatUsdCompact(tvl) });
    const vol24 = stats?.windows?.h24?.volumeUsd;
    if (vol24 != null && Number.isFinite(vol24) && vol24 > 0) {
      out.push({ label: "24h volume", value: formatUsdCompact(vol24) });
    }
    const txns24 = stats?.windows?.h24?.txns;
    if (txns24 != null && Number.isFinite(txns24) && txns24 > 0) {
      out.push({ label: "24h trades", value: formatNumber(txns24) });
    }
    if (feePct !== null) out.push({ label: "Fee", value: `${feePct}%` });
    return out;
  }, [pool.tvl_usd, stats, feePct]);

  // Swap prefill target: the token being viewed. Prefer the explicit page
  // token (token pages), then the displayed base token's resolved contract,
  // then the raw base asset id — first valid wins.
  const swapTokenAddress = useMemo(() => {
    const isAddr = (v?: string | null): v is string =>
      !!v && /^0x[a-fA-F0-9]{40}$/.test(v.trim());
    return [baseTokenInfo?.assetId, tokenImages[assetId0]?.asset_address, assetId0]
      .map((c) => c?.trim())
      .find(isAddr);
  }, [baseTokenInfo?.assetId, tokenImages, assetId0]);

  // BUY/SELL: re-seed the swap widget's direction and bring it into view.
  const focusSwap = useCallback((side: "buy" | "sell") => {
    setSwapSide(side);
    requestAnimationFrame(() => {
      const reduce =
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      swapPanelRef.current?.scrollIntoView({
        behavior: reduce ? "auto" : "smooth",
        block: "nearest",
      });
    });
  }, []);

  // ?swap=buy|sell deep link (follow-wallet alert CTAs land here): focus the
  // embedded ticket on that side once, on arrival. The param is consumed —
  // later manual side flips are never overridden.
  const swapParamApplied = useRef(false);
  useEffect(() => {
    if (swapParamApplied.current) return;
    try {
      const raw = new URLSearchParams(window.location.search).get("swap");
      if (raw === "buy" || raw === "sell") {
        swapParamApplied.current = true;
        // Let the page lay out before scrolling to the ticket.
        setTimeout(() => focusSwap(raw), 150);
      }
    } catch {
      /* URL parsing unavailable — no deep-link behavior */
    }
  }, [focusSwap]);

  // Shared pair controls (Favorite / Reverse / Fee / address copies) reused by
  // the standalone pair-page header strip and the embedded token-page bar.
  // Interactive-chip grammar: h-6, hairline border, hover sharpens.
  const pairControls = (
    <>
      <button
        type="button"
        onClick={() => toggleFavorite(pool.pool_name)}
        className={`inline-flex h-6 items-center gap-1 rounded border px-2 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
          favorited
            ? "border-gold/40 bg-gold/[0.10] text-gold hover:border-gold/60"
            : "border-border bg-card/60 text-muted-foreground hover:border-foreground/25 hover:text-foreground"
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
        className="inline-flex h-6 items-center gap-1 rounded border border-border bg-card/60 px-2 text-[11px] font-medium text-muted-foreground transition-colors duration-150 hover:border-foreground/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        title="Reverse pair direction"
      >
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M7 16V4m0 0L3 8m4-4l4 4M17 8v12m0 0l4-4m-4 4l-4-4" />
        </svg>
        <span>Reverse</span>
      </button>
      {/* Alert creation stays ON the chart (the level being typed usually
          comes from it) — the chip opens CreateAlertDialog with this pair
          prefilled instead of navigating to /notifications. */}
      <button
        type="button"
        onClick={() => setAlertOpen(true)}
        className="inline-flex h-6 items-center gap-1 rounded border border-border bg-card/60 px-2 text-[11px] font-medium text-muted-foreground transition-colors duration-150 hover:border-foreground/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        title={`Create a price, move, or volume alert for ${symbol0} / ${symbol1}`}
        aria-haspopup="dialog"
        aria-expanded={alertOpen}
      >
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        <span>Create alert</span>
      </button>
      {/* Share card (Wave 6) — the masthead's marketing artifact. */}
      <button
        type="button"
        onClick={() => setShareOpen(true)}
        className="inline-flex h-6 items-center gap-1 rounded border border-border bg-card/60 px-2 text-[11px] font-medium text-muted-foreground transition-colors duration-150 hover:border-foreground/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        title={`Share a ${symbol0} / ${symbol1} card`}
        aria-haspopup="dialog"
        aria-expanded={shareOpen}
      >
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="18" cy="5" r="3" />
          <circle cx="6" cy="12" r="3" />
          <circle cx="18" cy="19" r="3" />
          <path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4" />
        </svg>
        <span>Share</span>
      </button>
      {pool.pool_hash && (
        <CopyBtn text={pool.pool_hash} label={`Pool ${pool.pool_hash.slice(0, 8)}…`} />
      )}
      <CopyBtn text={tokenImages[assetId0]?.asset_address || assetId0} label={`${symbol0} Address`} />
      <CopyBtn text={tokenImages[assetId1]?.asset_address || assetId1} label={`${symbol1} Address`} />
    </>
  );

  return (
    <div
      className={
        compact
          ? "flex h-full min-h-0 flex-col"
          : embedded
            ? "space-y-4"
            : "page-enter space-y-4"
      }
      data-surface={!embedded && !compact ? "solid" : undefined}
      style={{ "--token-accent": tokenAccent } as CSSProperties}
    >
      {(!embedded || showPairControls) && (
        <>
          {/* Masthead — identity left (avatars, underlined base symbol, mono
              chips), the 44px mono price + ladder delta, order commitment
              right. Shared verbatim by the standalone pair page and the
              embedded token page (showPairControls), so both mastheads stay
              one grammar. Spec: docs/AURORA.md → Typography (masthead price)
              and Component grammar (BUY/SELL). */}
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex shrink-0 -space-x-1.5">
                {/* Accent surface 2 of 3: the base-token avatar ring. The
                    letter fallback stays neutral — only the ring is accent. */}
                {img0 ? (
                  <Image
                    src={img0}
                    alt={symbol0}
                    width={40}
                    height={40}
                    className="z-10 h-10 w-10 rounded-full object-cover ring-2 ring-token-accent"
                    unoptimized
                  />
                ) : (
                  <span className="z-10 flex h-10 w-10 items-center justify-center rounded-full bg-muted text-sm font-bold text-muted-foreground ring-2 ring-token-accent">
                    {symbol0.slice(0, 1).toUpperCase() || "?"}
                  </span>
                )}
                {img1 ? (
                  <Image
                    src={img1}
                    alt={symbol1}
                    width={40}
                    height={40}
                    className="h-10 w-10 rounded-full border-2 border-background object-cover"
                    unoptimized
                  />
                ) : (
                  <span className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-background bg-muted text-sm font-bold text-muted-foreground">
                    {symbol1.slice(0, 1).toUpperCase() || "?"}
                  </span>
                )}
              </span>
              <div className="min-w-0">
                {/* Title row wraps freely: identity, mono chips, action chips. */}
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                  <h1 className="text-xl font-semibold leading-tight text-foreground">
                    {/* Accent surface 1 of 3: the base-symbol 2px underline. */}
                    <span className="underline decoration-token-accent decoration-2 underline-offset-4">
                      {symbol0}
                    </span>
                    <span className="text-muted-foreground/60"> / {symbol1}</span>
                  </h1>
                  <span className="num inline-flex h-6 items-center gap-1 rounded border border-border bg-card/60 px-2 text-[11px] text-muted-foreground">
                    V2{feePct !== null ? ` · ${feePct}%` : ""}
                  </span>
                  {pairControls}
                </div>
                <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="num text-[44px] font-medium leading-none text-foreground">
                    {spotUsd != null ? (
                      formatUsdPrice(spotUsd)
                    ) : (
                      <span className="text-muted-foreground/50">{EM_DASH}</span>
                    )}
                  </span>
                  <span className={`num text-sm ${mastheadDelta.className}`} title="24h change">
                    {mastheadDelta.text}
                  </span>
                </div>
              </div>
            </div>
            {/* BUY/SELL — the system's only solid market green/red, reserved
                for order commitment. Ink constants per the paired-ink law. */}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => focusSwap("buy")}
                className="h-9 rounded bg-positive px-4 text-[13px] font-semibold text-[hsl(152_80%_8%)] transition-colors duration-150 hover:bg-positive/90 active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                Buy {symbol0}
              </button>
              <button
                type="button"
                onClick={() => focusSwap("sell")}
                className="h-9 rounded bg-negative px-4 text-[13px] font-semibold text-[hsl(356_80%_8%)] transition-colors duration-150 hover:bg-negative/90 active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                Sell {symbol0}
              </button>
            </div>
          </div>

          {/* Share card modal (L3, portaled): the masthead numbers as a
              marketing artifact. Token accent passed through — the portal
              can't inherit this wrapper's inline var. */}
          {shareOpen ? (
            <ShareCardDialog
              baseSymbol={symbol0}
              quoteSymbol={symbol1}
              priceText={spotUsd != null ? formatUsdPrice(spotUsd) : EM_DASH}
              deltaText={mastheadDelta.text}
              deltaDirection={mastheadDelta.direction}
              deltaMultiplier={mastheadDelta.multiplier}
              stats={shareStats}
              poolAddress={poolAddress}
              tokenAccent={tokenAccent}
              onClose={() => setShareOpen(false)}
            />
          ) : null}
          {alertOpen ? (
            <CreateAlertDialog
              open
              onClose={() => setAlertOpen(false)}
              poolName={pool.pool_name}
            />
          ) : null}
        </>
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
          {(() => {
            const chartCard = (
          <div
            className={
              chartFull
                ? "fixed inset-0 z-[120] flex flex-col bg-card pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
                : `flex-1 min-w-0 rounded-lg border border-border bg-card ${
                    compact ? "flex min-h-0 flex-col overflow-hidden" : ""
                  }`
            }
          >
            <div className="flex shrink-0 items-center justify-between px-3 py-1.5 border-b border-border">
              <span className="terminal-title">Price chart</span>
              <div className="flex items-center gap-1">
                {/* Interval switcher — control-level segmented grammar. */}
                <div className="flex items-center rounded border border-border p-0.5">
                  {INTERVALS.map((i) => (
                    <button
                      key={i}
                      type="button"
                      onClick={() => setCandleInterval(i)}
                      aria-pressed={candleInterval === i}
                      className={`rgl-no-drag rounded font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                        compact ? "h-6 px-1.5 text-[10px]" : "h-7 px-2 text-[12px]"
                      } ${
                        candleInterval === i
                          ? "bg-secondary text-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {i}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (!chartFull) setChartFullH(Math.max(320, window.innerHeight - 96));
                    setChartFull((v) => !v);
                  }}
                  title={chartFull ? "Exit full screen" : "Full screen"}
                  aria-label={chartFull ? "Exit full screen" : "Full screen chart"}
                  aria-pressed={chartFull}
                  className={`rgl-no-drag ml-1 inline-flex items-center justify-center rounded text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                    compact ? "h-6 w-6" : "h-7 w-7"
                  }`}
                >
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    {chartFull ? (
                      <>
                        <path d="M8 3v3a2 2 0 0 1-2 2H3" />
                        <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
                        <path d="M3 16h3a2 2 0 0 1 2 2v3" />
                        <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
                      </>
                    ) : (
                      <>
                        <path d="M15 3h6v6" />
                        <path d="M9 21H3v-6" />
                        <path d="M21 3l-7 7" />
                        <path d="M3 21l7-7" />
                      </>
                    )}
                  </svg>
                </button>
                {canToggleOverview ? (
                  <button
                    type="button"
                    onClick={toggleOverview}
                    className={
                      stacked
                        ? "rgl-no-drag ml-1 inline-flex h-6 items-center gap-1 rounded-xl border border-btn/50 bg-transparent px-2.5 text-[10px] font-semibold text-btn-ink transition-colors hover:border-primary hover:bg-primary/10 hover:text-primary"
                        : `rgl-no-drag ml-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                            overviewHidden
                              ? "text-muted-foreground/70 hover:bg-muted hover:text-foreground"
                              : "bg-primary/[0.10] text-primary hover:bg-primary/[0.12]"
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
            <div ref={chartFullBodyRef} className={chartFull ? "min-h-0 flex-1 p-1" : "p-1 shrink-0"}>
              {loadingCandles ? (
                <div className="skeleton rounded" style={{ height: chartFull ? chartFullH : chartHeight }} />
              ) : (
                <PriceChart
                  data={reversed ? invertCandles(candles) : candles}
                  height={chartFull ? chartFullH : chartHeight}
                  bare={chartFull}
                  onHeightChange={chartFull ? undefined : setChartHeight}
                  onNeedOlder={loadOlderCandles}
                  /* OWNER RULING (2026-08-21): the last-price line leaves the
                     token-accent system and speaks the THEME accent instead.
                     The per-token hue is a symbol hash, so this line was a
                     different colour on every pair (yellow here) and read as
                     arbitrary rather than as brand. --primary keeps it correct
                     under whichever theme is default -- orange on Satoshi,
                     sage on Stak -- instead of pinning one hex.
                     Accent surfaces 1 and 2 (the --token-accent var on the
                     page root, and the share card) keep the token identity. */
                  accentColor="var(--primary)"
                />
              )}
            </div>

            {/* Compact mode: recent trades fill the space under the chart
                (omitted in stacked multi cells, where the panel sits below). */}
            {compact && !stacked ? (
              <div className="flex min-h-0 flex-1 flex-col border-t border-border">
                <div className="flex shrink-0 items-center justify-between px-3 py-1.5">
                  <span className="text-[11px] font-semibold text-foreground">Recent trades</span>
                  <TradesAgeTick fetchedAt={tradesAt} />
                </div>
                <div className="min-h-[140px] flex-1 overflow-y-auto">
                  {loadingTrades ? (
                    <div className="skeleton h-24" />
                  ) : trades.length === 0 ? (
                    <p className="px-3 py-4 text-center text-[11px] text-muted-foreground">No recent trades</p>
                  ) : (
                    /* Embedded preview — fixed geometry (the widget's
                       exemption from density governance); voice + tokens
                       still follow the organism. */
                    <table className="w-full text-[11px]">
                      <thead className="sticky top-0 bg-card">
                        <tr className="border-b border-border">
                          <th className="terminal-title px-2 py-1.5 text-left font-medium">Age</th>
                          <th className="terminal-title px-2 py-1.5 text-left font-medium">Type</th>
                          <th className="terminal-title px-2 py-1.5 text-right font-medium">USD</th>
                          <th className="terminal-title px-2 py-1.5 text-right font-medium">{symbol0}</th>
                          <th className="terminal-title px-2 py-1.5 text-right font-medium">Price</th>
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
                              <td className="num whitespace-nowrap px-2 py-1 text-muted-foreground">
                                {t.created_at ? formatTimeAgo(t.created_at) : EM_DASH}
                              </td>
                              <td className="px-2 py-1">
                                <span className={`font-medium ${isBuy ? "text-positive-text" : "text-negative-text"}`}>
                                  {isBuy ? "Buy" : "Sell"}
                                </span>
                              </td>
                              <td className="num whitespace-nowrap px-2 py-1 text-right text-foreground">
                                {usd != null ? formatUsdCompactMicro(usd) : EM_DASH}
                              </td>
                              <td className="num whitespace-nowrap px-2 py-1 text-right text-foreground">
                                {formatDeltaAmount(amt0)}
                              </td>
                              <td
                                className={`num whitespace-nowrap px-2 py-1 text-right font-medium ${
                                  isBuy ? "text-positive-text" : "text-negative-text"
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
            );
            return chartFull ? createPortal(chartCard, document.body) : chartCard;
          })()}
          {/* Horizontal drag handle (not shown when stacked) */}
          <div
            ref={hDragRef}
            className={`${stacked || overviewHidden ? "hidden" : "hidden lg:flex"} w-2 cursor-col-resize items-center justify-center hover:bg-primary/[0.12] transition-colors`}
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
          {!compact && (
            // The order ticket. Buy (default) prefills the viewed token as the
            // output; the masthead Sell button re-seeds it as the input. The
            // key remount on side flip is deliberate — a deterministic reset
            // beats mutating a half-typed ticket underneath the trader.
            <div ref={swapPanelRef}>
              <SwapClient
                key={swapSide}
                initialTokenIn={
                  swapSide === "sell" && swapTokenAddress
                    ? { chainId: ROBINHOOD_CHAIN_ID, address: swapTokenAddress }
                    : undefined
                }
                initialTokenOut={
                  swapSide === "buy" && swapTokenAddress
                    ? { chainId: ROBINHOOD_CHAIN_ID, address: swapTokenAddress }
                    : undefined
                }
              />
            </div>
          )}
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
              className={`relative h-9 px-4 text-[13px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                bottomTab === "swaps"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Recent Swaps
              {bottomTab === "swaps" && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-primary" />
              )}
            </button>
            <button
              onClick={() => setBottomTab("traders")}
              className={`relative h-9 px-4 text-[13px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                bottomTab === "traders"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Top Traders
              {bottomTab === "traders" && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-primary" />
              )}
            </button>
            <button
              onClick={() => setBottomTab("holders")}
              className={`relative h-9 px-4 text-[13px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                bottomTab === "holders"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Top Holders
              {bottomTab === "holders" && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-primary" />
              )}
            </button>
            <button
              onClick={() => setBottomTab("nests")}
              className={`relative h-9 px-4 text-[13px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                bottomTab === "nests"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Nests
              {bottomTab === "nests" && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-primary" />
              )}
            </button>
          </div>
          {/* Trust chrome: the counting data-age tick replaces the pulsing
              dot (docs/AURORA.md motion law — nothing pulses, ever). Only
              rendered while the feed it describes is on screen. */}
          {bottomTab === "swaps" ? (
            <div className="flex items-center gap-1.5 py-2.5 pr-1">
              <span className="terminal-title">Feed</span>
              <TradesAgeTick fetchedAt={tradesAt} />
            </div>
          ) : null}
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
              <div className="skeleton h-48" />
            ) : trades.length === 0 ? (
              <p className="text-muted-foreground text-sm p-4">No swaps found.</p>
            ) : (
              /* Wave-1 table organism: density-governed rows (--row-h /
                 --table-fs), .terminal-title headers, right-aligned .num
                 numerics, spark flash on new prints. */
              <table className="screener-table w-full text-[length:var(--table-fs)]">
                <thead>
                  <tr className="border-b border-border">
                    <th className="terminal-title h-8 px-3 text-left align-middle font-medium whitespace-nowrap">Age</th>
                    <th className="terminal-title h-8 px-3 text-left align-middle font-medium whitespace-nowrap">Type</th>
                    <th className="terminal-title h-8 px-3 text-center align-middle font-medium whitespace-nowrap" title="Trade size tier">Size</th>
                    <th className="terminal-title h-8 px-3 text-right align-middle font-medium whitespace-nowrap">USD</th>
                    <th className="terminal-title h-8 px-3 text-right align-middle font-medium whitespace-nowrap">{symbol0}</th>
                    <th className="terminal-title h-8 px-3 text-right align-middle font-medium whitespace-nowrap">{symbol1}</th>
                    <th className="terminal-title h-8 px-3 text-right align-middle font-medium whitespace-nowrap">Price</th>
                    <th className="terminal-title h-8 px-3 text-right align-middle font-medium whitespace-nowrap" title="Execution vs spot">Impact</th>
                    <th className="terminal-title h-8 px-3 text-left align-middle font-medium whitespace-nowrap">Wallet</th>
                    <th className="terminal-title h-8 px-3 text-right align-middle font-medium whitespace-nowrap">Block</th>
                    <th className="terminal-title h-8 px-3 text-right align-middle font-medium whitespace-nowrap">Tx</th>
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
                      <tr
                        key={rowKey || `${txHash}-${i}`}
                        className={`h-[var(--row-h)] ${isNewTrade ? "animate-trade-flash" : ""}`}
                      >
                        <td className="num px-3 py-0 text-muted-foreground whitespace-nowrap">
                          {t.created_at ? formatTimeAgo(t.created_at) : EM_DASH}
                        </td>
                        <td className="px-3 py-0">
                          <span className={`font-medium ${isBuy ? "text-positive-text" : "text-negative-text"}`}>
                            {isBuy ? "Buy" : "Sell"}
                          </span>
                        </td>
                        <td className="px-3 py-0 text-center whitespace-nowrap">
                          {sizeTier ? (
                            <span className="text-sm" title={`${sizeTier.label} (≥$${sizeTier.minUsd.toLocaleString()})`}>
                              {sizeTier.emoji}
                            </span>
                          ) : (
                            <span className="text-muted-foreground/50">{EM_DASH}</span>
                          )}
                        </td>
                        <td className="num px-3 py-0 text-right font-medium text-foreground whitespace-nowrap">
                          {usd != null ? formatUsdCompactMicro(usd) : EM_DASH}
                        </td>
                        <td className="num px-3 py-0 text-right text-foreground whitespace-nowrap">
                          {formatDeltaAmount(amt0)}
                        </td>
                        <td className="num px-3 py-0 text-right text-foreground whitespace-nowrap">
                          {formatDeltaAmount(amt1)}
                        </td>
                        <td className={`num px-3 py-0 text-right font-medium whitespace-nowrap ${isBuy ? "text-positive-text" : "text-negative-text"}`}>
                          {formatUsdPrice(priceUsd)}
                        </td>
                        <td
                          className={`num px-3 py-0 text-right whitespace-nowrap text-[11px] ${
                            impact == null
                              ? "text-muted-foreground"
                              : impact.unfavorable
                                ? "text-negative-text/90"
                                : "text-positive-text/90"
                          }`}
                          title={spotUsd != null ? `vs spot ${formatUsdPrice(spotUsd)}` : undefined}
                        >
                          {formatImpactBps(impact)}
                        </td>
                        <td className="px-3 py-0 whitespace-nowrap">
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
                                onClick={() => void copyText(wallet)}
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
                            <span className="text-muted-foreground/50">{EM_DASH}</span>
                          )}
                        </td>
                        <td className="num px-3 py-0 text-right whitespace-nowrap">
                          {blockNum != null ? (
                            blockUrl ? (
                              <a
                                href={blockUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-primary/80 hover:text-primary hover:underline"
                              >
                                {blockNum.toLocaleString()}
                              </a>
                            ) : (
                              <span className="text-muted-foreground">{blockNum.toLocaleString()}</span>
                            )
                          ) : (
                            <span className="text-muted-foreground/50">{EM_DASH}</span>
                          )}
                        </td>
                        <td className="px-3 py-0 text-right">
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
                              onClick={() => void copyText(txHash)}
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
              <div className="skeleton h-48" />
            ) : topTraders.length === 0 ? (
              <p className="text-muted-foreground text-sm p-4">
                No trader stats yet — rollup backfill may still be running.
              </p>
            ) : (
              <table className="screener-table w-full text-[length:var(--table-fs)]">
                <thead>
                  <tr className="border-b border-border">
                    <th className="terminal-title h-8 px-4 text-left align-middle font-medium whitespace-nowrap">#</th>
                    <th className="terminal-title h-8 px-4 text-left align-middle font-medium whitespace-nowrap">Trader</th>
                    <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap">Bought</th>
                    <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap">Sold</th>
                    <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap">Volume</th>
                    <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap">Txns</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/40">
                  {topTraders.map((t, i) => {
                    const short =
                      t.trader.length > 12
                        ? `${t.trader.slice(0, 6)}…${t.trader.slice(-4)}`
                        : t.trader;
                    return (
                      <tr key={t.trader} className="h-[var(--row-h)]">
                        <td className="num px-4 py-0 text-muted-foreground/50">{i + 1}</td>
                        <td className="px-4 py-0 font-mono">
                          <a
                            href={`/nestmaps?address=${encodeURIComponent(t.trader)}`}
                            className="text-primary hover:underline"
                          >
                            {short}
                          </a>
                        </td>
                        <td className="num px-4 py-0 text-right text-positive-text">
                          {formatUsdCompactMicro(t.buyVolumeUsd)}
                        </td>
                        <td className="num px-4 py-0 text-right text-negative-text">
                          {formatUsdCompactMicro(t.sellVolumeUsd)}
                        </td>
                        <td className="num px-4 py-0 text-right font-medium text-foreground">
                          {formatUsdCompactMicro(t.totalVolumeUsd)}
                        </td>
                        <td className="num px-4 py-0 text-right text-muted-foreground">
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
              <div className="skeleton h-48" />
            ) : holders.length === 0 ? (
              <p className="text-muted-foreground text-sm p-4">
                No holders found.
              </p>
            ) : (
              <>
                {holderCount != null && (
                  <div className="num px-4 py-2 border-b border-border/50 text-[11px] text-muted-foreground">
                    {holderCount.toLocaleString()} holders · showing top{" "}
                    {holders.length}
                  </div>
                )}
                <table className="screener-table w-full text-[length:var(--table-fs)]">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="terminal-title h-8 px-4 text-left align-middle font-medium whitespace-nowrap">#</th>
                      <th className="terminal-title h-8 px-4 text-left align-middle font-medium whitespace-nowrap">
                        Address
                      </th>
                      <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap">
                        Balance
                      </th>
                      <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap">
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
                        <tr key={h.address} className="h-[var(--row-h)]">
                          <td className="num px-4 py-0 text-muted-foreground/50">
                            {i + 1}
                          </td>
                          <td className="px-4 py-0">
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
                                <span className="terminal-title rounded border border-border px-1 py-px">
                                  Contract
                                </span>
                              )}
                              <button
                                onClick={() =>
                                  void copyText(h.address)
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
                          <td className="num px-4 py-0 text-right text-foreground whitespace-nowrap">
                            {formatNumber(h.balance)}{" "}
                            <span className="text-muted-foreground text-[10px]">
                              {rawSymbol0}
                            </span>
                          </td>
                          <td className="num px-4 py-0 text-right text-foreground">
                            {h.percentage != null
                              ? `${h.percentage.toFixed(2)}%`
                              : EM_DASH}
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

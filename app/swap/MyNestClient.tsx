"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Users } from "lucide-react";
import {
  WidgetManager,
  type WidgetCatalogEntry,
} from "@/components/mynest/WidgetManager";
import { NestfolioHoldingsWidget } from "@/components/mynest/NestfolioHoldingsWidget";
import { NestTierWidget } from "@/components/mynest/NestTierWidget";
import {
  LiquidityWidget,
  getDefiPoolsLastFetch,
} from "@/components/mynest/LiquidityWidget";
import { NestChatPanel } from "@/components/chat/NestChatPanel";
import { NewsWidget } from "@/components/mynest/NewsWidget";
import { LiveFeedWidget } from "@/components/mynest/LiveFeedWidget";
import { WidgetFrame } from "@/components/mynest/WidgetFrame";
import { getPairListLastFetch } from "@/components/pairs/pair-list-feed";
import { getLiveTradesLastFetch } from "@/lib/hooks/useLiveTrades";
import { getPoolsLastUpdated } from "@/lib/hooks/usePoolsData";
import type { GridWidget, WidgetLayout } from "@/components/mynest/MyNestGrid";

const MyNestGrid = dynamic(
  () => import("@/components/mynest/MyNestGrid").then((m) => m.MyNestGrid),
  {
    ssr: false,
    loading: () => (
      <div className="space-y-3">
        <div className="skeleton h-8 w-48 rounded" />
        <div className="grid grid-cols-12 gap-3">
          <div className="skeleton col-span-8 h-[420px] rounded-lg" />
          <div className="skeleton col-span-4 h-[420px] rounded-lg" />
        </div>
      </div>
    ),
  },
);

const ChartWidget = dynamic(
  () => import("@/components/mynest/ChartWidget").then((m) => m.ChartWidget),
  {
    ssr: false,
    loading: () => <div className="skeleton h-full min-h-[280px] rounded-lg" />,
  },
);

const SwapClient = dynamic(
  () => import("./SwapClient").then((m) => m.SwapClient),
  {
    ssr: false,
    loading: () => <div className="skeleton h-full min-h-[280px] rounded-lg" />,
  },
);

const HotPairsSection = dynamic(
  () =>
    import("@/components/home/HotPairsSection").then((m) => m.HotPairsSection),
  { ssr: false },
);

const PairList = dynamic(
  () => import("@/components/pairs/PairList").then((m) => m.PairList),
  {
    ssr: false,
    loading: () => (
      <div className="space-y-1">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="skeleton h-7 rounded" />
        ))}
      </div>
    ),
  },
);

/** Default first chart widget token: HOODRAT on Robinhood Chain. */
const DEFAULT_CHART_ASSET_ID = "0x8e62f281f282686fca6dcb39288069a93fc23f1c";
const DEFAULT_CHART_SYMBOL = "HOODRAT";

/** Persisted add/remove state for dashboard widgets. */
const WIDGETS_STORAGE_KEY = "mynest-widgets-v1";
const MAX_EXTRA_CHARTS = 3;

/* Per-widget freshness budgets (docs/AURORA.md → Widget chrome: each widget
 * declares a freshnessBudgetMs; past it the tick reads "stale"). Widgets with
 * no real feed get NO tick — real or absent. */
/** Live trades poll every 15s (useLiveTrades) — four missed windows, same as
 * the Tape's telemetry chip. */
const LIVE_FEED_BUDGET_MS = 60_000;
/** Pools cache TTL 30s (usePoolsData) — 1.5×, same as the screener header. */
const HOT_PAIRS_BUDGET_MS = 45_000;
/** PairList silent refresh cadence and its budget (two missed + slack). */
const LIVE_DEX_REFRESH_MS = 30_000;
const LIVE_DEX_BUDGET_MS = 90_000;
/** Defi pools silent refresh is 60s (LiquidityWidget) — three windows. */
const LIQUIDITY_BUDGET_MS = 180_000;

/** Live Feed rows preference → exact-fit grid height (rows × ~26px + chrome). */
export type LiveFeedRows = 10 | 20 | 30;
const LIVE_FEED_ROW_OPTIONS: readonly LiveFeedRows[] = [10, 20, 30];
const LIVE_FEED_H: Record<LiveFeedRows, number> = { 10: 8, 20: 13, 30: 19 };

/** Every built-in widget the manager can show/hide. */
const WIDGET_CATALOG: WidgetCatalogEntry[] = [
  { id: "news", label: "News" },
  { id: "chart", label: "Chart" },
  { id: "swap", label: "Swap" },
  { id: "nestfolio", label: "Nestfolio" },
  { id: "nest-tier", label: "Nest Tier" },
  { id: "live-feed", label: "Live Feed" },
  { id: "hottest-pairs", label: "Hottest Pairs" },
  { id: "liquidity", label: "Liquidity" },
  { id: "guild", label: "Guild & Friends" },
  { id: "chat", label: "Chat" },
  { id: "live-dex-tokens", label: "Live DEX Tokens" },
];

/** Default 12-column tiling layout for the dashboard widgets. */
const DEFAULT_LAYOUT: WidgetLayout[] = [
  { i: "news", x: 0, y: 0, w: 12, h: 1, minW: 4, minH: 1, maxH: 1 },
  { i: "chart", x: 0, y: 3, w: 8, h: 16, minW: 4, minH: 8 },
  { i: "swap", x: 8, y: 3, w: 4, h: 11, minW: 3, minH: 8 },
  { i: "nestfolio", x: 8, y: 14, w: 4, h: 9, minW: 3, minH: 6 },
  { i: "nest-tier", x: 8, y: 23, w: 4, h: 6, minW: 3, minH: 4, maxH: 8 },
  // "live-feed" is appended dynamically — its height derives from the rows pref.
  { i: "hottest-pairs", x: 0, y: 19, w: 8, h: 5, minW: 3, minH: 4, maxH: 6 },
  // min/maxH pin the widget to its content (top-10 list) and migrate any
  // saved height outside the band back to default (see reconcile()).
  { i: "liquidity", x: 0, y: 24, w: 8, h: 10, minW: 4, minH: 8, maxH: 10 },
  { i: "guild", x: 0, y: 39, w: 4, h: 12, minW: 3, minH: 8 },
  { i: "chat", x: 4, y: 39, w: 4, h: 12, minW: 3, minH: 8 },
  { i: "live-dex-tokens", x: 0, y: 51, w: 8, h: 13, minW: 3, minH: 6 },
];

/**
 * "My Nest" dashboard. A composable set of modular widgets on a tiling grid.
 * Toggle the top-right lock to enter arrange mode, then drag widgets anywhere
 * or resize them from their edges; the rest reflow to fill freed space.
 *
 * Heavy chart/swap/grid bundles load after first paint via dynamic imports.
 */
export function MyNestClient({
  initialTokenIn,
  initialTokenOut,
}: {
  initialTokenIn?: { chainId: number; address: string };
  initialTokenOut?: { chainId: number; address: string };
}) {
  const [hidden, setHidden] = useState<string[]>([]);
  const [extraCharts, setExtraCharts] = useState<string[]>([]);
  const [liveFeedRows, setLiveFeedRows] = useState<LiveFeedRows>(10);
  const [prefsReady, setPrefsReady] = useState(false);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(WIDGETS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as {
          hidden?: unknown;
          extraCharts?: unknown;
          liveFeedRows?: unknown;
        };
        if (
          LIVE_FEED_ROW_OPTIONS.includes(parsed.liveFeedRows as LiveFeedRows)
        ) {
          setLiveFeedRows(parsed.liveFeedRows as LiveFeedRows);
        }
        if (Array.isArray(parsed.hidden)) {
          setHidden(
            parsed.hidden.filter((x): x is string => typeof x === "string"),
          );
        }
        if (Array.isArray(parsed.extraCharts)) {
          setExtraCharts(
            parsed.extraCharts
              .filter((x): x is string => typeof x === "string")
              .slice(0, MAX_EXTRA_CHARTS),
          );
        }
      }
    } catch {
      /* ignore */
    }
    setPrefsReady(true);
  }, []);

  useEffect(() => {
    if (!prefsReady) return;
    try {
      window.localStorage.setItem(
        WIDGETS_STORAGE_KEY,
        JSON.stringify({ hidden, extraCharts, liveFeedRows }),
      );
    } catch {
      /* ignore */
    }
  }, [hidden, extraCharts, liveFeedRows, prefsReady]);

  const toggleWidget = useCallback((id: string) => {
    setHidden((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }, []);

  const addChart = useCallback(() => {
    setExtraCharts((prev) => {
      if (prev.length >= MAX_EXTRA_CHARTS) return prev;
      for (let n = 2; n <= MAX_EXTRA_CHARTS + 2; n++) {
        const id = `chart-${n}`;
        if (!prev.includes(id)) return [...prev, id];
      }
      return prev;
    });
  }, []);

  const removeChart = useCallback((id: string) => {
    setExtraCharts((prev) => prev.filter((x) => x !== id));
  }, []);

  const allWidgets: GridWidget[] = useMemo(() => [
    { id: "news", node: <NewsWidget /> },
    {
      id: "chart",
      node: (
        <ChartWidget
          defaultAssetId={DEFAULT_CHART_ASSET_ID}
          defaultSymbol={DEFAULT_CHART_SYMBOL}
          compact
        />
      ),
    },
    {
      id: "swap",
      node: (
        <div className="mynest-swap-cell flex h-full w-full flex-col overflow-y-auto">
          <SwapClient
            initialTokenIn={initialTokenIn}
            initialTokenOut={initialTokenOut}
          />
        </div>
      ),
    },
    { id: "nestfolio", node: <NestfolioHoldingsWidget /> },
    {
      id: "nest-tier",
      node: (
        <WidgetFrame title="Nest Tier">
          <NestTierWidget />
        </WidgetFrame>
      ),
    },
    {
      // Guild & friends management moved to /social. The widget id ("guild")
      // and frame stay so users' saved grid layouts keep resolving; the cell
      // now just points at the new page.
      id: "guild",
      node: (
        <WidgetFrame title="Guild & Friends">
          <div className="flex h-full flex-col items-center justify-center gap-3 px-3 py-6 text-center">
            <Users className="h-6 w-6 text-muted-foreground/50" />
            <p className="text-[12px] text-muted-foreground">
              Friends &amp; guilds moved to{" "}
              <span className="font-semibold text-foreground">Social</span>.
            </p>
            <Link
              href="/social"
              className="inline-flex h-8 items-center rounded bg-primary px-3 text-[12px] font-semibold text-primary-foreground transition-colors duration-150 hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px"
            >
              Open Social
            </Link>
          </div>
        </WidgetFrame>
      ),
    },
    {
      id: "chat",
      node: (
        <WidgetFrame title="Chat">
          <NestChatPanel />
        </WidgetFrame>
      ),
    },
    {
      id: "live-feed",
      node: (
        <WidgetFrame
          title="Live Feed"
          flush
          feed={{
            getLastUpdated: getLiveTradesLastFetch,
            budgetMs: LIVE_FEED_BUDGET_MS,
            label: "trades feed",
          }}
        >
          <LiveFeedWidget rows={liveFeedRows} onRowsChange={setLiveFeedRows} />
        </WidgetFrame>
      ),
    },
    {
      id: "hottest-pairs",
      node: (
        <WidgetFrame
          title="Hottest Pairs"
          feed={{
            getLastUpdated: getPoolsLastUpdated,
            budgetMs: HOT_PAIRS_BUDGET_MS,
            label: "pools feed",
          }}
        >
          <HotPairsSection hideHeader />
        </WidgetFrame>
      ),
    },
    {
      id: "live-dex-tokens",
      node: (
        <WidgetFrame
          title="Live DEX Tokens"
          feed={{
            getLastUpdated: getPairListLastFetch,
            budgetMs: LIVE_DEX_BUDGET_MS,
            label: "pairs feed",
          }}
        >
          <PairList limit={100} showSort refreshMs={LIVE_DEX_REFRESH_MS} />
        </WidgetFrame>
      ),
    },
    {
      id: "liquidity",
      node: (
        <WidgetFrame
          title="Liquidity"
          feed={{
            getLastUpdated: getDefiPoolsLastFetch,
            budgetMs: LIQUIDITY_BUDGET_MS,
            label: "pools feed",
          }}
        >
          <LiquidityWidget />
        </WidgetFrame>
      ),
    },
    ...extraCharts.map((id) => ({
      id,
      node: (
        <ChartWidget
          defaultAssetId={DEFAULT_CHART_ASSET_ID}
          defaultSymbol={DEFAULT_CHART_SYMBOL}
          compact
        />
      ),
    })),
  ], [extraCharts, initialTokenIn, initialTokenOut, liveFeedRows]);

  const widgets = useMemo(
    () => allWidgets.filter((w) => !hidden.includes(w.id)),
    [allWidgets, hidden],
  );

  // Hidden widgets must not appear here either — the grid's reconciler only
  // places ids that exist, and a defaultLayout entry for a missing widget
  // makes react-grid-layout fight the layout on every sync.
  const defaultLayout = useMemo<WidgetLayout[]>(() => {
    const feedH = LIVE_FEED_H[liveFeedRows];
    return [
      ...DEFAULT_LAYOUT,
      // Exact-fit: min = max = h, so the grid always renders the feed at the
      // height its row count needs (reconcile snaps stale saved heights).
      { i: "live-feed", x: 8, y: 29, w: 4, h: feedH, minW: 3, minH: feedH, maxH: feedH },
      ...extraCharts.map((id, i) => ({
        i: id,
        x: 0,
        y: 64 + i * 12,
        w: 6,
        h: 12,
        minW: 4,
        minH: 8,
      })),
    ].filter((d) => !hidden.includes(d.i));
  }, [extraCharts, hidden, liveFeedRows]);

  if (!prefsReady) {
    return (
      <div className="space-y-3">
        <div className="skeleton h-8 w-48 rounded" />
        <div className="grid grid-cols-12 gap-3">
          <div className="skeleton col-span-8 h-[420px] rounded-lg" />
          <div className="skeleton col-span-4 h-[420px] rounded-lg" />
        </div>
      </div>
    );
  }

  return (
    <MyNestGrid
      widgets={widgets}
      defaultLayout={defaultLayout}
      layoutRevision={liveFeedRows}
      title="My Nest"
      subtitle="Your dashboard · swap and track Robinhood Chain tokens"
      toolbar={
        <WidgetManager
          catalog={WIDGET_CATALOG}
          hidden={hidden}
          extraCharts={extraCharts}
          maxExtraCharts={MAX_EXTRA_CHARTS}
          onToggle={toggleWidget}
          onAddChart={addChart}
          onRemoveChart={removeChart}
        />
      }
    />
  );
}

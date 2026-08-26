"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { Users } from "lucide-react";
import {
  WidgetManager,
  type WidgetCatalogEntry,
} from "@/components/mynest/WidgetManager";
import { toast } from "@/components/ui/Toaster";
import {
  onFocusChart,
  onPairBroadcast,
  parseChartHotkey,
  setFocusableCharts,
} from "@/lib/pair-broadcast";
import {
  MYNEST_LAYOUT_STORAGE_KEY,
  applyWorkspaceLayouts,
  deleteWorkspace,
  getWorkspacesServerSnapshot,
  getWorkspacesSnapshot,
  importWorkspaceFromHash,
  readStoredLayouts,
  saveWorkspace,
  subscribeWorkspaces,
  type Workspace,
  type WorkspaceImportReason,
} from "@/lib/workspaces";
import { NestfolioHoldingsWidget } from "@/components/mynest/NestfolioHoldingsWidget";
import { NestTierWidget } from "@/components/mynest/NestTierWidget";
import {
  LiquidityWidget,
  getDefiPoolsLastFetch,
} from "@/components/mynest/LiquidityWidget";
import { NestChatPanel } from "@/components/chat/NestChatPanel";
import { NewsWidget } from "@/components/mynest/NewsWidget";
import {
  AlertsWidget,
  ALERTS_WIDGET_BUDGET_MS,
  getAlertsWidgetLastFetch,
} from "@/components/mynest/AlertsWidget";
import { LiveFeedWidget } from "@/components/mynest/LiveFeedWidget";
import {
  MiniExplorerWidget,
  MINI_EXPLORER_BUDGET_MS,
  getMiniExplorerLastFetch,
} from "@/components/mynest/MiniExplorerWidget";
import { WidgetFrame } from "@/components/mynest/WidgetFrame";
import { getPairListLastFetch } from "@/components/pairs/pair-list-feed";
import { getLiveTradesLastFetch } from "@/lib/hooks/useLiveTrades";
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

const FanWidget = dynamic(
  () => import("@/components/mynest/FanWidget").then((m) => m.FanWidget),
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
  { id: "hottest-pairs", label: "Market Fan" },
  { id: "explorer", label: "Explorer" },
  { id: "alerts", label: "Alerts" },
  { id: "liquidity", label: "Liquidity" },
  { id: "guild", label: "Guild & Friends" },
  { id: "chat", label: "Chat" },
  { id: "live-dex-tokens", label: "Live DEX Tokens" },
];

/** Default 12-column tiling layout for the dashboard widgets — the owner's
 * arranged board, screenshotted and ratified 2026-08-26. Two columns: the
 * wide left lane (x0, w8) runs chart → Live DEX → guild+chat → liquidity;
 * the right rail (x8, w4) runs swap → live feed (appended dynamically) →
 * explorer → fan → nestfolio → nest tier. */
const DEFAULT_LAYOUT: WidgetLayout[] = [
  { i: "news", x: 0, y: 0, w: 12, h: 1, minW: 4, minH: 1, maxH: 1 },
  { i: "chart", x: 0, y: 1, w: 8, h: 16, minW: 4, minH: 8 },
  { i: "live-dex-tokens", x: 0, y: 17, w: 8, h: 13, minW: 3, minH: 6 },
  { i: "guild", x: 0, y: 30, w: 4, h: 12, minW: 3, minH: 8 },
  { i: "chat", x: 4, y: 30, w: 4, h: 12, minW: 3, minH: 8 },
  // min/maxH pin the widget to its content (top-10 list) and migrate any
  // saved height outside the band back to default (see reconcile()).
  { i: "liquidity", x: 0, y: 42, w: 8, h: 10, minW: 4, minH: 8, maxH: 10 },
  { i: "swap", x: 8, y: 1, w: 4, h: 11, minW: 3, minH: 8 },
  // "live-feed" is appended dynamically at x8 y12 — height from the rows pref.
  { i: "explorer", x: 8, y: 20, w: 4, h: 9, minW: 3, minH: 7, maxH: 12 },
  // The fan scales into whatever box it gets (fitHeight); the old h=5/maxH=6
  // band physically could not contain the hand — saved layouts in that band
  // migrate back to this default via reconcile().
  { i: "hottest-pairs", x: 8, y: 29, w: 4, h: 9, minW: 3, minH: 7, maxH: 12 },
  { i: "nestfolio", x: 8, y: 38, w: 4, h: 9, minW: 3, minH: 6 },
  { i: "nest-tier", x: 8, y: 47, w: 4, h: 6, minW: 3, minH: 4, maxH: 8 },
  { i: "alerts", x: 8, y: 53, w: 4, h: 9, minW: 3, minH: 6 },
];

/** Toast copy for the typed workspace-import rejections (lib/workspaces). */
const IMPORT_REASON_COPY: Record<WorkspaceImportReason, string> = {
  "too-large": "That workspace link is larger than any real board could be.",
  encoding: "That workspace link is damaged and couldn't be decoded.",
  version: "That workspace was exported by a newer version of Nest.",
  shape: "That workspace link didn't validate as a board.",
  full: "Your workspace list is full — delete one and try the link again.",
};

/**
 * "My Nest" dashboard. A composable set of modular widgets on a tiling grid.
 * Toggle the top-right lock to enter arrange mode, then drag widgets anywhere
 * or resize them from their edges; the rest reflow to fill freed space.
 *
 * Heavy chart/swap/grid bundles load after first paint via dynamic imports.
 *
 * Wave 6 board mechanics owned here:
 *  - WORKSPACES: named layout+prefs presets (lib/workspaces). Applying one
 *    writes the grid's storage key and remounts the grid (boardRevision) so
 *    it re-reads in one settle; saving captures the stored layouts plus the
 *    widget prefs this client already owns. /my-nest#ws=… imports on mount.
 *  - FOCUSED-PAIR BROADCAST: ⌘/Ctrl+1–9 (or the palette's "> focus chart N")
 *    focuses the Nth visible chart widget; the focused chart announces its
 *    pair (lib/pair-broadcast) and the swap widget reseeds its ticket from
 *    the announcement. Repeating the shortcut on the focused chart clears
 *    focus. Absent the shortcut, nothing changes.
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
  /** Bumped when a workspace is applied — remounts the grid to re-read storage. */
  const [boardRevision, setBoardRevision] = useState(0);
  /** The board-focused chart widget id, or null (the default: no mechanic). */
  const [focusedChartId, setFocusedChartId] = useState<string | null>(null);
  /** The last broadcast pair's token — reseeds the swap ticket when set. */
  const [broadcastTokenOut, setBroadcastTokenOut] = useState<{
    chainId: number;
    address: string;
  } | null>(null);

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

  /* ── Focused-pair broadcast (docs/AURORA.md → Widget chrome) ──────── */

  // The ⌘N target list: the built-in chart plus extra charts, minus hidden —
  // in board order, so ⌘1 is always the first visible chart.
  const chartIds = useMemo(
    () => ["chart", ...extraCharts].filter((id) => !hidden.includes(id)),
    [extraCharts, hidden],
  );

  // Register the count so the palette's "> focus chart N" actions exist
  // exactly while this board is mounted ("every control is real or absent").
  useEffect(() => {
    setFocusableCharts(chartIds.length);
    return () => setFocusableCharts(0);
  }, [chartIds.length]);

  const focusChart = useCallback(
    (index: number) => {
      const id = chartIds[index - 1];
      if (!id) return;
      // Repeat on the focused chart = unfocus (the mechanic's off switch).
      setFocusedChartId((prev) => (prev === id ? null : id));
    },
    [chartIds],
  );

  // ⌘/Ctrl+1–9. Only claimed when the Nth chart exists — otherwise the
  // browser keeps its own digit shortcuts. (Some browsers reserve these at
  // the OS level; the palette actions are the always-available path.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const index = parseChartHotkey(e);
      if (index == null || chartIds[index - 1] == null) return;
      e.preventDefault();
      focusChart(index);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [chartIds, focusChart]);

  // Palette bridge: "> focus chart N" dispatches the same request.
  useEffect(() => onFocusChart(focusChart), [focusChart]);

  // The focused chart's announcement retargets the swap ticket. SwapClient's
  // own "never clobber a manual pick" prefill rule applies unchanged.
  useEffect(
    () =>
      onPairBroadcast((p) => {
        if (p.tokenAddress) {
          setBroadcastTokenOut({ chainId: p.chainId, address: p.tokenAddress });
        }
      }),
    [],
  );

  // A hidden/removed chart cannot stay focused.
  useEffect(() => {
    if (focusedChartId && !chartIds.includes(focusedChartId)) {
      setFocusedChartId(null);
    }
  }, [chartIds, focusedChartId]);

  /* ── Workspaces (docs/AURORA.md → "New features" P2) ──────────────── */

  const workspaces = useSyncExternalStore(
    subscribeWorkspaces,
    getWorkspacesSnapshot,
    getWorkspacesServerSnapshot,
  );

  const applyWorkspaceToBoard = useCallback((ws: Workspace) => {
    applyWorkspaceLayouts(MYNEST_LAYOUT_STORAGE_KEY, ws);
    setHidden([...ws.widgets.hidden]);
    setExtraCharts([...ws.widgets.extraCharts]);
    setLiveFeedRows(
      LIVE_FEED_ROW_OPTIONS.includes(ws.widgets.liveFeedRows as LiveFeedRows)
        ? (ws.widgets.liveFeedRows as LiveFeedRows)
        : 10,
    );
    setFocusedChartId(null);
    setBoardRevision((r) => r + 1);
    toast({
      kind: "confirm",
      label: "Workspace applied",
      message: `“${ws.name}” is on the board.`,
    });
  }, []);

  const saveCurrentWorkspace = useCallback(
    (name: string): boolean => {
      const ws = saveWorkspace(name, {
        layouts: readStoredLayouts(MYNEST_LAYOUT_STORAGE_KEY),
        widgets: { hidden, extraCharts, liveFeedRows },
      });
      if (ws) {
        toast({
          kind: "confirm",
          label: "Workspace saved",
          message: `“${ws.name}” now holds this board.`,
        });
        return true;
      }
      toast({
        kind: "error",
        label: "Save failed",
        message: "The name or this board's layout didn't validate.",
      });
      return false;
    },
    [hidden, extraCharts, liveFeedRows],
  );

  const removeWorkspace = useCallback((ws: Workspace) => {
    if (deleteWorkspace(ws.id)) {
      toast({
        kind: "info",
        label: "Workspace deleted",
        message: `“${ws.name}” was removed.`,
      });
    }
  }, []);

  // /my-nest#ws=<payload> — import once on mount, then strip the fragment so
  // refresh/back never re-imports. Malformed payloads toast, never crash.
  useEffect(() => {
    const result = importWorkspaceFromHash(window.location.hash);
    if (result == null) return;
    window.history.replaceState(
      null,
      "",
      window.location.pathname + window.location.search,
    );
    if (result.ok) {
      toast({
        kind: "confirm",
        label: "Workspace imported",
        message: `“${result.workspace.name}” was added to your workspaces.`,
      });
    } else {
      toast({
        kind: "error",
        label: "Import rejected",
        message: IMPORT_REASON_COPY[result.reason],
      });
    }
  }, []);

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
          widgetId="chart"
          focused={focusedChartId === "chart"}
        />
      ),
    },
    {
      id: "swap",
      node: (
        <div className="mynest-swap-cell flex h-full w-full flex-col overflow-y-auto">
          {/* A focused chart's broadcast reseeds the ticket via the same
              prefill contract token pages use; absent a broadcast the page
              props pass through untouched. */}
          <SwapClient
            initialTokenIn={initialTokenIn}
            initialTokenOut={broadcastTokenOut ?? initialTokenOut}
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
              className="inline-flex h-8 items-center rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px"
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
      // The fan widget owns its frame (ScreenerLiveFeed precedent): its
      // title and header select switch between the trending decks.
      node: <FanWidget />,
    },
    {
      id: "explorer",
      node: (
        <WidgetFrame
          title="Explorer"
          flush
          feed={{
            getLastUpdated: getMiniExplorerLastFetch,
            budgetMs: MINI_EXPLORER_BUDGET_MS,
            label: "explorer feed",
          }}
        >
          <MiniExplorerWidget />
        </WidgetFrame>
      ),
    },
    {
      id: "alerts",
      node: (
        <WidgetFrame
          title="Alerts"
          flush
          feed={{
            getLastUpdated: getAlertsWidgetLastFetch,
            budgetMs: ALERTS_WIDGET_BUDGET_MS,
            label: "alerts inbox",
          }}
        >
          <AlertsWidget />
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
          {/* favoritesFirst: First Flight's starred tokens (and any star
              toggled later) lead this board — the onboarding stars literally
              shape My Nest (docs/AURORA.md → First Flight onboarding). */}
          <PairList
            limit={100}
            showSort
            refreshMs={LIVE_DEX_REFRESH_MS}
            favoritesFirst
          />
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
          widgetId={id}
          focused={focusedChartId === id}
        />
      ),
    })),
  ], [
    broadcastTokenOut,
    extraCharts,
    focusedChartId,
    initialTokenIn,
    initialTokenOut,
    liveFeedRows,
  ]);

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
      { i: "live-feed", x: 8, y: 12, w: 4, h: feedH, minW: 3, minH: feedH, maxH: feedH },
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
      // Remount on workspace apply so the grid re-reads the storage key the
      // apply just wrote — one settle, no live-grid resync fight.
      key={`board-${boardRevision}`}
      storageKey={MYNEST_LAYOUT_STORAGE_KEY}
      widgets={widgets}
      defaultLayout={defaultLayout}
      layoutRevision={liveFeedRows}
      title="My Nest"
      // Reset view also restores every removed widget (owner ruling
      // 2026-08-26). Added charts are the user's own creations, not part of
      // the default board, so they stay.
      onResetView={() => setHidden([])}
      subtitle={
        <>
          <span className="max-md:hidden">
            Your modular dashboard · swap and track Robinhood Chain tokens ·
            add or remove widgets and resize them anywhere you&apos;d like
          </span>
          {/* Owner ruling 2026-08-21: on phones this slot carries the
              desktop steer instead -- the modular grid is a pointer surface
              and the honest move is to say so where the tagline sat. */}
          <span className="md:hidden">
            To enjoy the full nest dashboard experience, please use a
            non-mobile browser
          </span>
        </>
      }
      toolbar={
        <WidgetManager
          catalog={WIDGET_CATALOG}
          hidden={hidden}
          extraCharts={extraCharts}
          maxExtraCharts={MAX_EXTRA_CHARTS}
          onToggle={toggleWidget}
          onAddChart={addChart}
          onRemoveChart={removeChart}
          workspaces={workspaces}
          onApplyWorkspace={applyWorkspaceToBoard}
          onSaveWorkspace={saveCurrentWorkspace}
          onDeleteWorkspace={removeWorkspace}
        />
      }
    />
  );
}

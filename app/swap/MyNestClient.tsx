"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { Users } from "lucide-react";
import { NestfolioHoldingsWidget } from "@/components/mynest/NestfolioHoldingsWidget";
import { NestTierWidget } from "@/components/mynest/NestTierWidget";
import { LiquidityWidget } from "@/components/mynest/LiquidityWidget";
import { NestChatPanel } from "@/components/chat/NestChatPanel";
import { NewsWidget } from "@/components/mynest/NewsWidget";
import { WidgetFrame } from "@/components/mynest/WidgetFrame";
import type { GridWidget, WidgetLayout } from "@/components/mynest/MyNestGrid";

const MyNestGrid = dynamic(
  () => import("@/components/mynest/MyNestGrid").then((m) => m.MyNestGrid),
  {
    ssr: false,
    loading: () => (
      <div className="space-y-3">
        <div className="h-8 w-48 animate-pulse rounded bg-muted/30" />
        <div className="grid grid-cols-12 gap-3">
          <div className="col-span-8 h-[420px] animate-pulse rounded-2xl bg-muted/20" />
          <div className="col-span-4 h-[420px] animate-pulse rounded-2xl bg-muted/20" />
        </div>
      </div>
    ),
  },
);

const ChartWidget = dynamic(
  () => import("@/components/mynest/ChartWidget").then((m) => m.ChartWidget),
  {
    ssr: false,
    loading: () => <div className="h-full min-h-[280px] animate-pulse rounded-2xl bg-muted/20" />,
  },
);

const SwapClient = dynamic(
  () => import("./SwapClient").then((m) => m.SwapClient),
  {
    ssr: false,
    loading: () => <div className="h-full min-h-[280px] animate-pulse rounded-lg bg-muted/20" />,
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
          <div key={i} className="h-7 animate-pulse rounded bg-muted/30" />
        ))}
      </div>
    ),
  },
);

/** Default first chart widget token: HOODRAT on Robinhood Chain. */
const DEFAULT_CHART_ASSET_ID = "0x8e62f281f282686fca6dcb39288069a93fc23f1c";
const DEFAULT_CHART_SYMBOL = "HOODRAT";

/** Default 12-column tiling layout for the dashboard widgets. */
const DEFAULT_LAYOUT: WidgetLayout[] = [
  { i: "news", x: 0, y: 0, w: 12, h: 1, minW: 4, minH: 1, maxH: 1 },
  { i: "chart", x: 0, y: 3, w: 8, h: 16, minW: 4, minH: 8 },
  { i: "swap", x: 8, y: 3, w: 4, h: 11, minW: 3, minH: 8 },
  { i: "nestfolio", x: 8, y: 14, w: 4, h: 9, minW: 3, minH: 6 },
  { i: "nest-tier", x: 8, y: 23, w: 4, h: 6, minW: 3, minH: 4, maxH: 8 },
  { i: "hottest-pairs", x: 0, y: 19, w: 8, h: 5, minW: 3, minH: 4, maxH: 6 },
  { i: "liquidity", x: 0, y: 24, w: 8, h: 15, minW: 4, minH: 10 },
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
  const widgets: GridWidget[] = [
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
              className="rounded-2xl bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground"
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
      id: "hottest-pairs",
      node: (
        <WidgetFrame title="Hottest Pairs">
          <HotPairsSection hideHeader />
        </WidgetFrame>
      ),
    },
    {
      id: "live-dex-tokens",
      node: (
        <WidgetFrame title="Live DEX Tokens">
          <PairList limit={100} showSort />
        </WidgetFrame>
      ),
    },
    {
      id: "liquidity",
      node: (
        <WidgetFrame title="Liquidity">
          <LiquidityWidget />
        </WidgetFrame>
      ),
    },
  ];

  return (
    <MyNestGrid
      widgets={widgets}
      defaultLayout={DEFAULT_LAYOUT}
      title="My Nest"
      subtitle="Your dashboard · swap and track Robinhood Chain tokens"
    />
  );
}

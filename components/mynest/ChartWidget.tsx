"use client";

import { useMemo, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { WidgetTokenPicker, type WidgetTokenOption } from "./WidgetTokenPicker";
import { DEFAULT_MULTICHART_TOKENS, type DefaultChartToken } from "./MultiChartGrid";
import { useResolvedPool } from "./useResolvedPool";

const PairDetailClient = dynamic(
  () =>
    import("@/app/pair/[pairAddress]/PairDetailClient").then((m) => m.PairDetailClient),
  {
    ssr: false,
    loading: () => (
      <div className="space-y-3">
        <div className="h-[280px] motion-safe:animate-pulse rounded-lg bg-muted/30" />
        <div className="h-24 motion-safe:animate-pulse rounded-lg bg-muted/20" />
      </div>
    ),
  },
);

const MultiChartGrid = dynamic(
  () => import("./MultiChartGrid").then((m) => m.MultiChartGrid),
  {
    ssr: false,
    loading: () => (
      <div className="grid h-full grid-cols-2 gap-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="motion-safe:animate-pulse rounded-lg bg-muted/30" />
        ))}
      </div>
    ),
  },
);

type ViewMode = "single" | "multi";

/**
 * "My Nest" chart widget. In single view the user picks any pooled token and the
 * widget renders that token's highest-TVL pool via the embedded pair detail UI
 * (same component used on token pages, so behaviour stays in parity). In multi
 * view it shows a 2×2 grid of independently selectable charts.
 *
 * The widget fills its grid cell; sizing is owned by the surrounding tiling grid
 * (drag an edge in arrange mode to resize).
 */
export function ChartWidget({
  defaultAssetId,
  defaultSymbol,
  compact = false,
}: {
  defaultAssetId: string;
  defaultSymbol: string;
  /** Render a slimmer chart (no bottom swaps/holders table or chat) for dashboards. */
  compact?: boolean;
}) {
  const { pools } = usePoolsData(100);
  const [assetId, setAssetId] = useState(defaultAssetId);
  const [picked, setPicked] = useState<WidgetTokenOption | null>(null);
  const [view, setView] = useState<ViewMode>("single");

  const { resolved, loading, error } = useResolvedPool(assetId);

  const multiDefaults = useMemo<DefaultChartToken[]>(
    () => [
      { symbol: defaultSymbol, assetId: defaultAssetId },
      ...DEFAULT_MULTICHART_TOKENS.slice(1),
    ],
    [defaultAssetId, defaultSymbol]
  );

  const currentSymbol = resolved?.token.asset_type ?? picked?.symbol ?? defaultSymbol;
  const currentImage = resolved?.token.asset_image ?? picked?.image ?? null;

  return (
    <section
      className="relative flex h-full w-full flex-col overflow-hidden rounded-lg border border-border bg-card/75"
    >
      <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-border px-2.5">
        <div className="min-w-0">
          <h2 className="truncate font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
            {view === "multi" ? "Chart — Multi-lane desk" : "Chart — Token & pool"}
          </h2>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {/* Single / Multi view toggle */}
          <div className="flex items-center rounded-md border border-border bg-muted/40 p-0.5">
            {(["single", "multi"] as ViewMode[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setView(m)}
                className={`rounded-sm px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  view === m
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
                title={m === "single" ? "Single chart" : "4-chart grid"}
              >
                {m === "single" ? "Single" : "Multi"}
              </button>
            ))}
          </div>

          {view === "single" && resolved ? (
            <Link
              href={`/pair/${resolved.poolAddress}`}
              className="hidden items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-muted hover:text-primary sm:inline-flex"
            >
              View full chart
              <svg
                className="h-3 w-3"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M7 17L17 7" />
                <path d="M8 7h9v9" />
              </svg>
            </Link>
          ) : null}

          {view === "single" ? (
            <WidgetTokenPicker
              pools={pools}
              value={assetId}
              currentSymbol={currentSymbol}
              currentImage={currentImage}
              onSelect={(t) => {
                setPicked(t);
                setAssetId(t.assetId);
              }}
            />
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden p-3 sm:p-4">
          {view === "multi" ? (
            <MultiChartGrid pools={pools} defaults={multiDefaults} />
          ) : loading && !resolved ? (
            <div className="space-y-3">
              <div className="h-[280px] motion-safe:animate-pulse rounded-lg bg-muted/30" />
              <div className="h-24 motion-safe:animate-pulse rounded-lg bg-muted/20" />
            </div>
          ) : resolved ? (
            <PairDetailClient
              key={resolved.poolAddress}
              pool={resolved.pool}
              poolAddress={resolved.poolAddress}
              embedded
              compact={compact}
              showInsights={compact}
              holdersTokenAddress={resolved.token.asset_id}
              baseTokenInfo={{
                assetId: resolved.token.asset_address ?? resolved.token.asset_id,
                supply: resolved.token.supply ?? null,
                decimals: 18,
                holders: null,
              }}
            />
          ) : (
            <div className="flex h-[280px] flex-col items-center justify-center gap-2 text-center">
              <p className="text-sm font-medium text-foreground">{error ?? "Nothing to show"}</p>
              <p className="text-[12px] text-muted-foreground/70">
                Pick a different token from the selector above.
              </p>
            </div>
          )}
        </div>
    </section>
  );
}

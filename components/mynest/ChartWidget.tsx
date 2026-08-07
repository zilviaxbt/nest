"use client";

import { useEffect, useMemo, useState, type CSSProperties } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { tokenAccentTriple } from "@/lib/format";
import { guardedTokenAccent } from "@/lib/token-accent";
import { broadcastPair, pickTokenAddress } from "@/lib/pair-broadcast";
import { ROBINHOOD_CHAIN_ID } from "@/lib/swap/constants";
import { tokenDisplayName } from "@/lib/utils";
import { WidgetFrame } from "./WidgetFrame";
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
        <div className="skeleton h-[280px] rounded-lg" />
        <div className="skeleton h-24 rounded-lg" />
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
          <div key={i} className="skeleton rounded-lg" />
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
 * WidgetFrame v2 chrome: the title bar carries the widget's ONE context chip —
 * the charted token's identity (16px round avatar + mono symbol in the
 * governed --token-accent) — plus the view toggle, open link, picker, and
 * maximize. The trades data-age tick lives inside the embedded pair organism,
 * next to the feed it measures.
 *
 * Focused-pair broadcast (Wave 6, opt-in): when the board marks this widget
 * focused (⌘1–9 / palette "> focus chart N"), the frame carries the heat
 * edge and the widget announces its resolved pair via lib/pair-broadcast so
 * sibling widgets that can retarget follow (the swap ticket reseeds; other
 * charts may). It re-announces when the focused chart's token changes.
 * Absent focus, nothing is dispatched — zero behavior change.
 */
export function ChartWidget({
  defaultAssetId,
  defaultSymbol,
  compact = false,
  widgetId = "chart",
  focused = false,
}: {
  defaultAssetId: string;
  defaultSymbol: string;
  /** Render a slimmer chart (no bottom swaps/holders table or chat) for dashboards. */
  compact?: boolean;
  /** Grid widget id — the broadcast's source tag ("chart", "chart-2", …). */
  widgetId?: string;
  /** Board focus (set by ⌘1–9 / the palette); drives edge + broadcast. */
  focused?: boolean;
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

  // Per-token identity, accentGuard-governed (lib/token-accent): hue-collides
  // with the theme's market colors → falls back to var(--primary).
  const tokenAccent = guardedTokenAccent(tokenAccentTriple(currentSymbol));

  // Focused-pair broadcast: only while focused, only in single view, only
  // once a pool actually resolved — and again when the pool changes while
  // focus is held. Payloads are validated in lib/pair-broadcast.
  useEffect(() => {
    if (!focused || view !== "single" || !resolved) return;
    const s0 = tokenDisplayName(resolved.pool.token0);
    const s1 = tokenDisplayName(resolved.pool.token1);
    const baseIsToken0 =
      (resolved.pool.token0_asset_id ?? "").toLowerCase() ===
      resolved.token.asset_id.toLowerCase();
    broadcastPair({
      source: widgetId,
      poolName: resolved.pool.pool_name,
      poolAddress: resolved.poolAddress,
      baseSymbol: resolved.token.asset_type ?? (baseIsToken0 ? s0 : s1),
      quoteSymbol: baseIsToken0 ? s1 : s0,
      tokenAddress: pickTokenAddress(resolved.token.asset_address, resolved.token.asset_id),
      chainId: ROBINHOOD_CHAIN_ID,
    });
  }, [focused, view, resolved, widgetId]);

  return (
    <WidgetFrame
      focused={focused}
      title={view === "multi" ? "Chart — Multi-lane desk" : "Chart — Token & pool"}
      contextChip={
        view === "single" ? (
          <span
            className="flex min-w-0 shrink-0 items-center gap-1.5"
            style={{ "--token-accent": tokenAccent } as CSSProperties}
            title={`${currentSymbol} — charted token`}
          >
            {currentImage ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={currentImage}
                alt=""
                width={16}
                height={16}
                className="rounded-full"
              />
            ) : (
              <span className="flex h-4 w-4 items-center justify-center rounded-full bg-muted text-[8px] font-bold text-muted-foreground">
                {currentSymbol.slice(0, 1)}
              </span>
            )}
            <span className="num truncate text-[10px] text-token-accent">
              {currentSymbol}
            </span>
          </span>
        ) : undefined
      }
      actions={
        <>
          {/* Single / Multi view toggle — control-level segmented, compacted
              for the h-7 title bar. */}
          <div
            className="flex items-center rounded border border-border p-0.5"
            role="group"
            aria-label="Chart view"
          >
            {(["single", "multi"] as ViewMode[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setView(m)}
                aria-pressed={view === m}
                className={`rgl-no-drag h-[18px] rounded-sm px-2 text-[10px] font-medium leading-none transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  view === m
                    ? "bg-secondary text-foreground"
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
              className="rgl-no-drag hidden rounded-sm px-1 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:inline"
              title="View full chart"
            >
              Open ↗
            </Link>
          ) : null}

          {view === "single" ? (
            <WidgetTokenPicker
              compact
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
        </>
      }
    >
      {view === "multi" ? (
        <MultiChartGrid pools={pools} defaults={multiDefaults} />
      ) : loading && !resolved ? (
        <div className="space-y-3">
          <div className="skeleton h-[280px] rounded-lg" />
          <div className="skeleton h-24 rounded-lg" />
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
    </WidgetFrame>
  );
}

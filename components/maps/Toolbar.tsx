"use client";

import { useCallback } from "react";
import { WidgetDataAge } from "@/components/mynest/WidgetDataAge";
import { TIME_RANGE_OPTIONS } from "@/lib/maps/constants";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import { cn } from "@/lib/utils";
import { SearchBar } from "./SearchBar";

/** Graph snapshots are pulled on demand; past this age the tick reads "stale". */
const GRAPH_FRESHNESS_BUDGET_MS = 5 * 60_000;

export function Toolbar() {
  const {
    viewMode,
    dispatch,
    refresh,
    settings,
    loading,
    showFilters,
    showSettings,
    isFullscreen,
    graph,
    centerAddress,
    walletDetails,
    tokenDetails,
  } = useNestMaps();

  const exportGraph = () => {
    if (!graph) return;
    const payload = {
      exportedAt: new Date().toISOString(),
      centerAddress,
      viewMode,
      graph,
      wallet: walletDetails,
      token: tokenDetails,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `nestmaps-${(centerAddress ?? "graph").slice(0, 10)}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const toggleFullscreen = () => {
    dispatch({ type: "TOGGLE_FULLSCREEN" });
    if (!isFullscreen) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  };

  const generatedAt = graph?.generatedAt ?? null;
  const getGraphAge = useCallback(() => generatedAt, [generatedAt]);

  return (
    <>
      {/* Left floating cluster — mode, search, filters */}
      <div className="pointer-events-none absolute left-3 top-3 z-20 flex max-w-[min(640px,calc(100%-10rem))] flex-col gap-2">
        <div className="pointer-events-auto flex items-center gap-2 rounded-lg border border-border bg-card px-2 py-1.5">
          <div className="flex items-center gap-0.5 rounded border border-border p-0.5">
            {(["wallet", "token"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => dispatch({ type: "SET_VIEW_MODE", mode })}
                className={cn(
                  "h-7 rounded px-3 text-[12px] font-medium transition-colors duration-150",
                  viewMode === mode
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {mode === "wallet" ? "Address" : "Contract"}
              </button>
            ))}
          </div>

          <div className="min-w-0 flex-1">
            <SearchBar compact />
          </div>

          <ToolbarButton
            title="Filters"
            active={showFilters}
            onClick={() => dispatch({ type: "TOGGLE_FILTERS" })}
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
            </svg>
          </ToolbarButton>

          <label
            title="Relationship history is available for all time"
            className="relative flex h-8 items-center gap-1 rounded border border-border bg-card px-2 text-muted-foreground transition-colors duration-150 hover:bg-primary/[0.06] hover:text-foreground"
          >
            <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="3" y="4" width="18" height="18" rx="2" />
              <path d="M16 2v4M8 2v4M3 10h18" />
            </svg>
            <select
              disabled
              value={settings.timeRange}
              onChange={(e) =>
                dispatch({
                  type: "SET_SETTINGS",
                  settings: { timeRange: e.target.value as typeof settings.timeRange },
                })
              }
              className="max-w-[4.5rem] cursor-pointer appearance-none bg-transparent font-mono text-[10px] font-medium text-inherit focus:outline-none"
              aria-label="Time range"
            >
              {TIME_RANGE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value} className="bg-popover text-foreground">
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {/* Right floating cluster — graph data-age, refresh, tools */}
      <div className="pointer-events-none absolute right-3 top-3 z-20 flex items-center gap-2">
        <div className="pointer-events-auto flex items-center gap-1.5 rounded-lg border border-border bg-card px-2 py-1.5">
          {generatedAt != null && (
            <span className="flex items-center px-2">
              <WidgetDataAge
                getLastUpdated={getGraphAge}
                budgetMs={GRAPH_FRESHNESS_BUDGET_MS}
                label="graph snapshot"
              />
            </span>
          )}
          {graph?.truncated && <span className="px-1 text-[10px] text-muted-foreground" title="This graph contains a bounded sample of relationships">Partial graph</span>}

          <ToolbarButton title="Refresh" onClick={() => refresh()} disabled={loading}>
            <svg
              className={cn("h-4 w-4", loading && "motion-safe:animate-spin")}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M21 12a9 9 0 1 1-9-9" />
              <path d="M21 3v6h-6" />
            </svg>
          </ToolbarButton>

          <ToolbarButton title="Export graph JSON" onClick={exportGraph} disabled={!graph || loading}>
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
          </ToolbarButton>

          <ToolbarButton
            title="Settings"
            active={showSettings}
            onClick={() => dispatch({ type: "TOGGLE_SETTINGS" })}
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="3" />
              <path d="M12 1v2m0 18v2M4.22 4.22l1.42 1.42m12.72 12.72l1.42 1.42M1 12h2m18 0h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42" />
            </svg>
          </ToolbarButton>

          <ToolbarButton title="Fullscreen" onClick={toggleFullscreen}>
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              {isFullscreen ? (
                <>
                  <path d="M8 3v3a2 2 0 0 1-2 2H3" />
                  <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
                  <path d="M3 16h3a2 2 0 0 1 2 2v3" />
                  <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
                </>
              ) : (
                <>
                  <path d="M8 3H5a2 2 0 0 0-2 2v3" />
                  <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
                  <path d="M3 16v3a2 2 0 0 0 2 2h3" />
                  <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
                </>
              )}
            </svg>
          </ToolbarButton>
        </div>
      </div>
    </>
  );
}

function ToolbarButton({
  children,
  onClick,
  title,
  disabled,
  active,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  title: string;
  disabled?: boolean;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "relative flex h-8 w-8 items-center justify-center rounded border border-border bg-card text-muted-foreground transition-colors duration-150 hover:bg-primary/[0.06] hover:text-foreground disabled:pointer-events-none disabled:opacity-40",
        active && "heat-edge-primary bg-primary/[0.10] text-foreground",
      )}
    >
      {children}
    </button>
  );
}

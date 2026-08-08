"use client";

import { Minus, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { SwapSettingsPopover } from "./SwapSettingsPopover";

type Tab = { id: string; label: string; disabled?: boolean };

const TABS: Tab[] = [
  { id: "swap", label: "Swap" },
  { id: "limit", label: "Limit", disabled: true },
  { id: "twap", label: "TWAP", disabled: true },
];

/**
 * Terminal chrome for the swap card, matching the landing deck panels: a
 * flush mono title bar ("SWAP — ROUTE SIM", settings gear, minimize) with
 * the mode tabs on a second row. The tabs are mono micro-label FURNITURE
 * (sanctioned — they are the panel's mode dial, not action buttons). No
 * status dot: liveness is never claimed by decoration (docs/AURORA.md).
 */
export function SwapHeader({
  activeTab = "swap",
  slippageBps,
  defaultBps,
  maxBps,
  onSlippageChange,
  minimized,
  onToggleMinimize,
}: {
  activeTab?: string;
  slippageBps: number;
  defaultBps: number;
  maxBps: number;
  onSlippageChange: (bps: number) => void;
  /** When provided, renders a minimize/expand toggle for the whole widget. */
  minimized?: boolean;
  onToggleMinimize?: () => void;
}) {
  return (
    <div>
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border pl-3 pr-1.5">
        <span className="flex min-w-0 items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          <span className="truncate">Swap — Route Sim</span>
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <SwapSettingsPopover
            slippageBps={slippageBps}
            defaultBps={defaultBps}
            maxBps={maxBps}
            onChange={onSlippageChange}
          />
          {onToggleMinimize ? (
            <button
              type="button"
              onClick={onToggleMinimize}
              className="rounded-md p-1.5 text-muted-foreground/70 transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              title={minimized ? "Expand" : "Minimize"}
              aria-label={minimized ? "Expand swap widget" : "Minimize swap widget"}
            >
              {minimized ? <Plus className="h-4 w-4" /> : <Minus className="h-4 w-4" />}
            </button>
          ) : null}
        </div>
      </div>

      {minimized ? null : (
        <div
          className="flex items-center gap-1.5 border-b border-border px-3 py-2"
          role="tablist"
          aria-label="Swap mode"
        >
          {TABS.map((tab) => {
            const active = tab.id === activeTab;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={tab.disabled}
                title={tab.disabled ? "Coming soon" : undefined}
                className={cn(
                  "rounded-md border px-2.5 py-1 font-mono text-[10px] uppercase tracking-widest transition-colors",
                  active
                    ? // Border and tint stay brand; the label itself rests in
                      // the theme's foreground so the active mode reads white.
                      "border-primary/50 bg-primary/10 text-foreground"
                    : tab.disabled
                      ? "cursor-not-allowed border-transparent text-muted-foreground/40"
                      : "border-transparent text-muted-foreground hover:text-foreground"
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

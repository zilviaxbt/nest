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

/** Compact tab row + settings gear at the top of the swap card. */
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
    <div className="mb-3 flex items-center justify-between">
      <div className="flex items-center gap-1" role="tablist" aria-label="Swap mode">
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
                "rounded-full px-3 py-1.5 text-[14px] font-semibold transition-colors",
                active
                  ? "bg-muted text-foreground"
                  : tab.disabled
                    ? "cursor-not-allowed text-muted-foreground/40"
                    : "text-muted-foreground hover:text-foreground"
              )}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
      <div className="flex items-center gap-1">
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
            className="rounded-md p-1.5 text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground"
            title={minimized ? "Expand" : "Minimize"}
            aria-label={minimized ? "Expand swap widget" : "Minimize swap widget"}
          >
            {minimized ? <Plus className="h-4 w-4" /> : <Minus className="h-4 w-4" />}
          </button>
        ) : null}
      </div>
    </div>
  );
}

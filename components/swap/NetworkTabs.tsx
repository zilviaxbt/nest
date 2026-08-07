"use client";

import { Layers } from "lucide-react";
import { networkName } from "@/lib/swap/widget-logic";
import { cn } from "@/lib/utils";
import { ChainIcon } from "./TokenLogoWithChainBadge";

/** Sentinel chain id for the cross-chain "All networks" tab. */
export const ALL_NETWORKS = 0;

/**
 * Network selector inside the token modal, as a control-level segmented
 * control (docs/AURORA.md → Component grammar, TABS): bordered container,
 * h-7 segments, active = bg-secondary — sentence case, never uppercase.
 */
export function NetworkTabs({
  chains,
  active,
  onChange,
  includeAll = false,
}: {
  chains: number[];
  active: number;
  onChange: (chainId: number) => void;
  /** Prepend an "All networks" tab (ALL_NETWORKS sentinel). */
  includeAll?: boolean;
}) {
  const tabs = includeAll ? [ALL_NETWORKS, ...chains] : chains;
  return (
    <div
      className="inline-flex max-w-full flex-wrap items-center gap-0.5 self-start rounded border border-border p-0.5"
      role="tablist"
      aria-label="Network"
    >
      {tabs.map((chainId) => {
        const isActive = chainId === active;
        const isAll = chainId === ALL_NETWORKS;
        return (
          <button
            key={chainId}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(chainId)}
            className={cn(
              "flex h-7 items-center gap-1.5 rounded px-3 text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
              isActive
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {isAll ? (
              <Layers className="h-3.5 w-3.5" />
            ) : (
              <ChainIcon chainId={chainId} size={14} />
            )}
            {isAll ? "All networks" : networkName(chainId)}
          </button>
        );
      })}
    </div>
  );
}

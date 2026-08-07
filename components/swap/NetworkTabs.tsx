"use client";

import { Layers } from "lucide-react";
import { networkName } from "@/lib/swap/widget-logic";
import { cn } from "@/lib/utils";
import { ChainIcon } from "./TokenLogoWithChainBadge";

/** Sentinel chain id for the cross-chain "All networks" tab. */
export const ALL_NETWORKS = 0;

/** Network selector tabs inside the token modal. */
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
    <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Network">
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
              "flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-widest transition-colors",
              isActive
                ? "border-primary/50 bg-primary/10 text-primary"
                : "border-border bg-muted/40 text-muted-foreground hover:border-primary/40 hover:text-foreground"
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

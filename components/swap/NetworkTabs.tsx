"use client";

import { networkName } from "@/lib/swap/widget-logic";
import { cn } from "@/lib/utils";
import { ChainIcon } from "./TokenLogoWithChainBadge";

/** Network selector tabs inside the token modal. */
export function NetworkTabs({
  chains,
  active,
  onChange,
}: {
  chains: number[];
  active: number;
  onChange: (chainId: number) => void;
}) {
  return (
    <div className="flex items-center gap-2" role="tablist" aria-label="Network">
      {chains.map((chainId) => {
        const isActive = chainId === active;
        return (
          <button
            key={chainId}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(chainId)}
            className={cn(
              "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[13px] font-medium transition-colors",
              isActive
                ? "border-primary/40 bg-primary/10 text-foreground"
                : "border-border bg-muted/40 text-muted-foreground hover:text-foreground"
            )}
          >
            <ChainIcon chainId={chainId} size={16} />
            {networkName(chainId)}
          </button>
        );
      })}
    </div>
  );
}

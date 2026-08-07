"use client";

import { ChevronDown } from "lucide-react";
import type { TokenRef } from "@/lib/swap/types";
import { cn } from "@/lib/utils";
import { TokenLogoWithChainBadge } from "./TokenLogoWithChainBadge";

/**
 * Token-selector control. Selected: a chip-voiced control carrying the round
 * token avatar (market object) + mono symbol. Unselected: a small primary
 * button reading "Select token" — sentence case, sans (uppercase never on
 * buttons). Clicking opens the token modal, where network + token are chosen
 * together.
 */
export function TokenSelectorButton({
  token,
  chainId,
  onClick,
}: {
  token: TokenRef | null;
  /** Chain to badge the logo with (used before a token resolves). */
  chainId: number;
  onClick: () => void;
}) {
  const selected = Boolean(token);
  return (
    <button
      type="button"
      onClick={onClick}
      aria-haspopup="dialog"
      className={cn(
        "group flex h-8 shrink-0 items-center gap-1.5 rounded transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        selected
          ? "border border-border bg-muted/40 py-1 pl-1 pr-2 font-mono text-xs font-semibold text-foreground hover:border-primary/40 hover:bg-muted"
          : "border border-btn/50 bg-transparent px-3 font-sans text-[12px] font-semibold text-btn-ink hover:border-primary hover:bg-primary/10 hover:text-primary"
      )}
    >
      {selected && token ? (
        <>
          <TokenLogoWithChainBadge
            logoUrl={token.logoUrl}
            symbol={token.symbol}
            chainId={token.chainId ?? chainId}
            size={22}
          />
          <span className="max-w-[7rem] truncate">{token.symbol}</span>
        </>
      ) : (
        <span>Select token</span>
      )}
      <ChevronDown className="h-3.5 w-3.5 opacity-70 transition-transform group-hover:translate-y-0.5" />
    </button>
  );
}

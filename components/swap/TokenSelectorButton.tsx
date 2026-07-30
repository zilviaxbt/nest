"use client";

import { ChevronDown } from "lucide-react";
import type { TokenRef } from "@/lib/swap/types";
import { cn } from "@/lib/utils";
import { TokenLogoWithChainBadge } from "./TokenLogoWithChainBadge";

/**
 * Prominent rounded token-selector pill. Shows the token logo (with a subtle
 * chain badge), symbol, and a chevron. Clicking opens the token modal, where
 * network + token are chosen together.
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
        "group flex shrink-0 items-center gap-2 rounded-full py-1.5 pl-1.5 pr-3 text-sm font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring/50",
        selected
          ? "bg-muted text-foreground hover:bg-accent"
          : "bg-primary pl-3 text-primary-foreground hover:bg-primary/90"
      )}
    >
      {selected && token ? (
        <>
          <TokenLogoWithChainBadge
            logoUrl={token.logoUrl}
            symbol={token.symbol}
            chainId={token.chainId ?? chainId}
            size={28}
          />
          <span className="max-w-[7rem] truncate">{token.symbol}</span>
        </>
      ) : (
        <span>Select token</span>
      )}
      <ChevronDown className="h-4 w-4 opacity-70 transition-transform group-hover:translate-y-0.5" />
    </button>
  );
}

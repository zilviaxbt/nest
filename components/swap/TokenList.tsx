"use client";

import { BadgeCheck } from "lucide-react";
import { formatBalanceDisplay, formatUsd } from "@/lib/swap/widget-logic";
import { cn } from "@/lib/utils";
import { TokenLogoWithChainBadge } from "./TokenLogoWithChainBadge";

/** A selectable token entry surfaced in the modal (identity = chainId+address). */
export interface TokenChoice {
  chainId: number;
  address: string;
  symbol: string;
  name: string;
  logoUrl?: string | null;
  verified?: boolean;
}

export function tokenChoiceKey(t: TokenChoice): string {
  return `${t.chainId}:${t.address.toLowerCase()}`;
}

/**
 * One selectable row on the list grammar (docs/AURORA.md → Component
 * grammar): hover = bg-primary/[0.06]; the selected row = bg-primary/[0.10]
 * + the inset heat edge; balances are right-aligned mono (.num). Symbol is
 * Satoshi 600, the pair meta muted.
 */
function TokenRow({
  token,
  balance,
  usdValue,
  selected,
  onSelect,
}: {
  token: TokenChoice;
  balance?: number;
  usdValue?: number;
  selected?: boolean;
  onSelect: (t: TokenChoice) => void;
}) {
  const usd = balance !== undefined && balance > 0 ? formatUsd(usdValue) : undefined;
  return (
    <button
      type="button"
      onClick={() => onSelect(token)}
      className={cn(
        "flex w-full items-center gap-3 rounded px-2 py-2.5 text-left transition-colors duration-150 hover:bg-primary/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
        selected && "heat-edge-primary bg-primary/[0.10]"
      )}
    >
      <TokenLogoWithChainBadge
        logoUrl={token.logoUrl}
        symbol={token.symbol}
        chainId={token.chainId}
        size={36}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1">
          <span className="truncate text-sm font-semibold text-foreground">{token.symbol}</span>
          {token.verified ? <BadgeCheck className="h-3.5 w-3.5 shrink-0 text-primary" /> : null}
        </span>
        <span className="block truncate text-[12px] text-muted-foreground">{token.name}</span>
      </span>
      {balance !== undefined && balance > 0 ? (
        <span className="flex shrink-0 flex-col items-end">
          <span className="num text-right text-[12px] font-medium text-foreground">
            {formatBalanceDisplay(balance)}
          </span>
          {usd ? (
            <span className="num text-right text-[11px] text-muted-foreground">{usd}</span>
          ) : null}
        </span>
      ) : null}
    </button>
  );
}

export function TokenList({
  tokens,
  getBalance,
  getUsdValue,
  selectedKey,
  onSelect,
  emptyLabel = "No tokens found.",
  loading,
}: {
  tokens: TokenChoice[];
  getBalance?: (t: TokenChoice) => number | undefined;
  getUsdValue?: (t: TokenChoice) => number | undefined;
  selectedKey?: string;
  onSelect: (t: TokenChoice) => void;
  emptyLabel?: string;
  loading?: boolean;
}) {
  if (loading) {
    // Geometry-matched skeleton rows (identity slots only — numeric slots
    // would get em-dashes, but these rows carry none). The .skeleton class
    // is the single sanctioned two-step breathe; no shimmer, no pulse.
    return (
      <div className="space-y-1 py-1">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="flex items-center gap-3 px-2 py-2.5">
            <div className="skeleton h-9 w-9 rounded-full" />
            <div className="flex-1 space-y-1.5">
              <div className="skeleton h-3 w-20 rounded" />
              <div className="skeleton h-2.5 w-32 rounded" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (tokens.length === 0) {
    return <p className="px-2 py-8 text-center text-sm text-muted-foreground">{emptyLabel}</p>;
  }
  return (
    <div className="space-y-0.5">
      {tokens.map((t) => {
        const key = tokenChoiceKey(t);
        return (
          <TokenRow
            key={key}
            token={t}
            balance={getBalance?.(t)}
            usdValue={getUsdValue?.(t)}
            selected={key === selectedKey}
            onSelect={onSelect}
          />
        );
      })}
    </div>
  );
}

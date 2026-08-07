"use client";

import type { TokenRef } from "@/lib/swap/types";
import { formatBalanceDisplay } from "@/lib/swap/widget-logic";
import { SwapAmountInput } from "./SwapAmountInput";
import { TokenSelectorButton } from "./TokenSelectorButton";

/**
 * One asset panel ("You pay" / "You receive") in the swap grammar: mono
 * micro-label with balance/Max on the top row (furniture), token selector
 * left and the 24px right-aligned mono amount on the main row (numbers sit
 * right, per the deck's route-sim language), USD readout under the amount.
 */
export function SwapAssetPanel({
  label,
  token,
  chainId,
  amount,
  onAmountChange,
  readOnly,
  loading,
  usdValue,
  balance,
  showMax,
  onMax,
  onSelectToken,
}: {
  label: string;
  token: TokenRef | null;
  chainId: number;
  amount: string;
  onAmountChange?: (value: string) => void;
  readOnly?: boolean;
  loading?: boolean;
  usdValue?: string;
  balance?: number;
  showMax?: boolean;
  onMax?: () => void;
  onSelectToken: () => void;
}) {
  const hasBalance = balance !== undefined && Number.isFinite(balance);
  return (
    <div className="rounded-md border border-border bg-secondary/60 px-3 py-2.5 transition-colors focus-within:border-primary/40">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
          {label}
        </span>
        {hasBalance ? (
          <span className="flex items-center gap-1.5 font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
            <span className="tabular-nums normal-case">
              Bal {formatBalanceDisplay(balance)}
              {token ? ` ${token.symbol}` : ""}
            </span>
            {showMax && onMax ? (
              <button
                type="button"
                onClick={onMax}
                className="flex h-6 items-center rounded border border-border bg-card/60 px-1.5 font-mono text-[10px] font-medium normal-case tracking-normal text-primary transition-colors duration-150 hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                Max
              </button>
            ) : null}
          </span>
        ) : null}
      </div>

      <div className="mt-1.5 flex items-center gap-3">
        <TokenSelectorButton token={token} chainId={chainId} onClick={onSelectToken} />
        <div className="min-w-0 flex-1">
          <SwapAmountInput
            value={amount}
            onChange={onAmountChange}
            readOnly={readOnly}
            loading={loading}
            ariaLabel={`${label} amount`}
          />
        </div>
      </div>

      <div className="num mt-1 h-[14px] text-right text-[10px] text-muted-foreground">
        {usdValue ?? " "}
      </div>
    </div>
  );
}

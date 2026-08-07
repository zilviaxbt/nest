"use client";

import type { TokenRef } from "@/lib/swap/types";
import { formatBalanceDisplay } from "@/lib/swap/widget-logic";
import { SwapAmountInput } from "./SwapAmountInput";
import { TokenSelectorButton } from "./TokenSelectorButton";

/**
 * One asset panel ("You pay" / "You receive") in the swap grammar.
 *
 * Reading order is VALUE → ASSET (owner ruling 2026-08-07, matching the
 * ticket convention every trader arrives with): mono micro-label alone on
 * the top row, the 24px left-aligned amount leading the main row with the
 * token selector trailing it, and a footer that mirrors the pair — USD
 * under the amount, balance/Max under the selector. The footer holds a
 * fixed min height so a late balance or USD readout never nudges the panel.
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
      <span className="block font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
        {label}
      </span>

      <div className="mt-1.5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <SwapAmountInput
            value={amount}
            onChange={onAmountChange}
            readOnly={readOnly}
            loading={loading}
            ariaLabel={`${label} amount`}
          />
        </div>
        <TokenSelectorButton token={token} chainId={chainId} onClick={onSelectToken} />
      </div>

      <div className="mt-1 flex min-h-[24px] items-center justify-between gap-2">
        <span className="num text-[10px] text-muted-foreground">{usdValue ?? " "}</span>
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
    </div>
  );
}

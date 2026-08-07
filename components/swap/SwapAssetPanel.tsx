"use client";

import type { TokenRef } from "@/lib/swap/types";
import { formatBalanceDisplay } from "@/lib/swap/widget-logic";
import { SwapAmountInput } from "./SwapAmountInput";
import { TokenSelectorButton } from "./TokenSelectorButton";

/**
 * One asset pill ("YOU PAY" / "YOU RECEIVE") in the landing route-sim
 * language: mono uppercase label with balance/MAX on the top row, amount
 * input + token selector on the main row, USD readout below.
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
          <span className="flex items-center gap-1 font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
            <span className="tabular-nums normal-case">
              Bal {formatBalanceDisplay(balance)}
              {token ? ` ${token.symbol}` : ""}
            </span>
            {showMax && onMax ? (
              <button
                type="button"
                onClick={onMax}
                className="rounded px-1 py-0.5 font-semibold text-primary transition-colors hover:bg-primary/10"
              >
                MAX
              </button>
            ) : null}
          </span>
        ) : null}
      </div>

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

      <div className="mt-1 h-[14px] font-mono text-[10px] tabular-nums text-muted-foreground">
        {usdValue ?? " "}
      </div>
    </div>
  );
}

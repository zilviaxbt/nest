"use client";

import type { TokenRef } from "@/lib/swap/types";
import { formatBalanceDisplay } from "@/lib/swap/widget-logic";
import { SwapAmountInput } from "./SwapAmountInput";
import { TokenSelectorButton } from "./TokenSelectorButton";

/**
 * One stacked asset panel ("You pay" / "You receive"): a large amount on the
 * left and a token-selector pill on the right, with USD value and balance/MAX
 * below. Soft surface, minimal borders — familiar Uniswap/CoW styling.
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
    <div className="rounded-3xl bg-muted/40 p-4 transition-colors focus-within:bg-muted/60">
      <div className="mb-2 text-[13px] font-medium text-muted-foreground">{label}</div>

      <div className="flex items-center gap-3">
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

      <div className="mt-2 flex items-center justify-between text-[12px] text-muted-foreground">
        <span>{usdValue ? usdValue : "\u00A0"}</span>
        {hasBalance ? (
          <span className="flex items-center gap-1.5">
            <span>
              Balance: {formatBalanceDisplay(balance)}
              {token ? ` ${token.symbol}` : ""}
            </span>
            {showMax && onMax ? (
              <button
                type="button"
                onClick={onMax}
                className="rounded-md px-1.5 py-0.5 text-[11px] font-semibold text-primary hover:bg-primary/10"
              >
                MAX
              </button>
            ) : null}
          </span>
        ) : (
          <span>&nbsp;</span>
        )}
      </div>
    </div>
  );
}

"use client";

import { useState } from "react";
import { ChevronDown } from "lucide-react";
import type { NestSwapQuote } from "@/lib/swap/types";
import { formatTokenAmount } from "@/lib/swap/format";
import { cn } from "@/lib/utils";

function DetailRow({ label, value, emphasis }: { label: string; value: string; emphasis?: boolean }) {
  return (
    <div className="flex items-center justify-between text-[12px]">
      <span className="text-muted-foreground">{label}</span>
      <span className={emphasis ? "font-semibold text-foreground" : "text-foreground"}>{value}</span>
    </div>
  );
}

/**
 * Collapsible quote summary. Compact rate row by default; expands to the full
 * cost/route breakdown. Only rendered when a quote exists, so the empty state
 * stays clean.
 */
export function QuoteSummary({ quote }: { quote: NestSwapQuote }) {
  const [open, setOpen] = useState(false);

  const rate =
    quote.exchangeRate != null
      ? `1 ${quote.tokenIn.symbol} = ${quote.exchangeRate} ${quote.tokenOut.symbol}`
      : `${quote.formattedAmountIn} ${quote.tokenIn.symbol} → ${quote.formattedAmountOut} ${quote.tokenOut.symbol}`;

  const minReceived =
    quote.minimumAmountOut !== undefined
      ? `${formatTokenAmount(quote.minimumAmountOut, quote.tokenOut.decimals)} ${quote.tokenOut.symbol}`
      : "—";

  const provider = quote.routeSummary.find((s) => s.provider)?.provider;
  const routeLabel = quote.routeSummary.map((s) => s.label).join(" → ");

  return (
    <div className="rounded-2xl bg-muted/30">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between px-3.5 py-2.5 text-[13px] font-medium text-foreground"
      >
        <span className="truncate">{rate}</span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div className="space-y-1.5 border-t border-border/60 px-3.5 py-3">
          <DetailRow label="Minimum received" value={minReceived} />
          {quote.priceImpactBps !== undefined ? (
            <DetailRow label="Price impact" value={`${(quote.priceImpactBps / 100).toFixed(2)}%`} />
          ) : null}
          {quote.estimatedNetworkCostUsd ? (
            <DetailRow label="Network cost" value={`$${quote.estimatedNetworkCostUsd}`} />
          ) : null}
          {quote.estimatedBridgeCostUsd ? (
            <DetailRow label="Bridge cost" value={`$${quote.estimatedBridgeCostUsd}`} />
          ) : null}
          {/* Nest fee is always explicit and never hidden in other costs. */}
          <DetailRow label="Nest interface fee" value={quote.nestFeeDisplay} emphasis />
          {routeLabel ? <DetailRow label="Route" value={routeLabel} /> : null}
          {provider ? <DetailRow label="Provider" value={provider} /> : null}
        </div>
      ) : null}
    </div>
  );
}

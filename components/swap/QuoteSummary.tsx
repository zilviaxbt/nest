"use client";

import type { NestSwapQuote } from "@/lib/swap/types";
import { formatTokenAmount } from "@/lib/swap/format";
import { cn } from "@/lib/utils";

function DetailRow({
  label,
  value,
  emphasis,
  valueClassName,
}: {
  label: string;
  value: string;
  emphasis?: boolean;
  valueClassName?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-3 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
      <span className="shrink-0">{label}</span>
      <span
        className={cn(
          "truncate normal-case tabular-nums",
          emphasis ? "font-semibold text-foreground" : "text-foreground/80",
          valueClassName
        )}
      >
        {value}
      </span>
    </div>
  );
}

/**
 * The quote rendered in the landing route-sim language: the winning route
 * carries the inset heat edge (the platform's one emphasis gesture — the
 * deck demo's BEST ring became the real grammar), then a flat mono breakdown
 * ending in the simulated check. Only rendered when a quote exists, so the
 * empty state stays clean.
 */
export function QuoteSummary({ quote }: { quote: NestSwapQuote }) {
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
    <div className="space-y-2">
      <div className="heat-edge-primary flex items-center justify-between gap-2 rounded border border-border bg-primary/[0.06] px-2 py-[5px] font-mono text-[10px] text-foreground">
        <span className="truncate">{routeLabel || provider || "Direct route"}</span>
        <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
          {quote.formattedAmountOut} {quote.tokenOut.symbol}
          <span className="font-semibold text-primary">BEST</span>
        </span>
      </div>

      <div className="space-y-1 border-t border-border pt-1.5">
        <DetailRow label="Rate" value={rate} />
        {quote.priceImpactBps !== undefined ? (
          <DetailRow
            label="Price impact"
            value={`${(quote.priceImpactBps / 100).toFixed(2)}%`}
          />
        ) : null}
        <DetailRow label="Min received" value={minReceived} />
        {quote.estimatedNetworkCostUsd ? (
          <DetailRow label="Network cost" value={`$${quote.estimatedNetworkCostUsd}`} />
        ) : null}
        {quote.estimatedBridgeCostUsd ? (
          <DetailRow label="Bridge cost" value={`$${quote.estimatedBridgeCostUsd}`} />
        ) : null}
        {/* Nest fee is always explicit and never hidden in other costs. */}
        <DetailRow label="Nest interface fee" value={quote.nestFeeDisplay} emphasis />
        {provider ? <DetailRow label="Provider" value={provider} /> : null}
        <DetailRow
          label="Route simulated"
          value="✓"
          valueClassName="text-success"
        />
      </div>
    </div>
  );
}

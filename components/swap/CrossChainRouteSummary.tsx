"use client";

import { ArrowRight } from "lucide-react";
import { networkName } from "@/lib/swap/widget-logic";
import { ChainIcon } from "./TokenLogoWithChainBadge";

/** Compact source → destination badge for cross-chain routes. */
export function CrossChainRouteSummary({
  sourceChainId,
  destinationChainId,
  estimatedDurationSeconds,
}: {
  sourceChainId: number;
  destinationChainId: number;
  estimatedDurationSeconds?: number;
}) {
  const arrival =
    estimatedDurationSeconds && estimatedDurationSeconds > 0
      ? estimatedDurationSeconds >= 60
        ? `~${Math.round(estimatedDurationSeconds / 60)} min`
        : `~${estimatedDurationSeconds}s`
      : null;

  return (
    <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2">
      <div className="flex items-center gap-2 text-[13px] font-medium text-foreground">
        <ChainIcon chainId={sourceChainId} size={16} />
        <span>{networkName(sourceChainId)}</span>
        <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" />
        <ChainIcon chainId={destinationChainId} size={16} />
        <span>{networkName(destinationChainId)}</span>
      </div>
      {arrival ? (
        <span className="text-[12px] text-muted-foreground">
          Arrival <span className="num">{arrival}</span>
        </span>
      ) : null}
    </div>
  );
}

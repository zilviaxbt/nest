"use client";

import { BadgeCheck, Info } from "lucide-react";
import type { NestFeeTier } from "@/lib/swap/types";
import { cn } from "@/lib/utils";

function formatUsd(value: number): string {
  return `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Compact fee-tier indicator for the swap widget. Shows the wallet's current
 * tier + fee and, when they aren't at the top, how much more $NEST unlocks the
 * next tier. Hidden entirely when the tier program is not configured.
 */
export function FeeTierNotice({ feeTier }: { feeTier: NestFeeTier | null }) {
  if (!feeTier || !feeTier.discountEnabled) return null;

  const holdingKnown = feeTier.holdingUsd != null;
  const next = feeTier.nextTier;
  const atTop = !next;
  const gapUsd =
    next && holdingKnown ? Math.max(0, next.minUsd - (feeTier.holdingUsd as number)) : null;

  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-2xl px-3.5 py-2.5 text-[12px]",
        atTop
          ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
          : "bg-muted/40 text-muted-foreground"
      )}
    >
      {atTop ? (
        <BadgeCheck className="mt-0.5 h-4 w-4 shrink-0" />
      ) : (
        <Info className="mt-0.5 h-4 w-4 shrink-0" />
      )}
      <div className="leading-snug">
        <span className="font-semibold text-foreground">
          {feeTier.name} · {feeTier.percent}% fee
        </span>
        {holdingKnown ? (
          <span className="text-muted-foreground"> ({formatUsd(feeTier.holdingUsd as number)} in $NEST)</span>
        ) : null}
        {next ? (
          <span>
            {" "}— hold{" "}
            {gapUsd != null && gapUsd > 0
              ? `${formatUsd(gapUsd)} more`
              : `${formatUsd(next.minUsd)}+`}{" "}
            of $NEST to reach {next.name} ({next.percent}%).
          </span>
        ) : (
          <span> — top tier unlocked.</span>
        )}
      </div>
    </div>
  );
}

"use client";

import { EM_DASH, formatUsdCompactMicro } from "@/lib/format";
import { formatDelta } from "@/lib/market-format";
import type { NumbersStrip as StripData } from "@/lib/portfolio/dashboard";

function signedUsd(v: number): string {
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${formatUsdCompactMicro(Math.abs(v))}`;
}

function StripCell({
  label,
  value,
  tone,
  sub,
}: {
  label: string;
  value: string;
  /** Market tone for the value; undefined = plain foreground. */
  tone?: "positive" | "negative" | "muted";
  sub?: string | null;
}) {
  const toneClass =
    tone === "positive"
      ? "text-positive"
      : tone === "negative"
        ? "text-negative"
        : tone === "muted"
          ? "text-muted-foreground/60"
          : "text-foreground";
  return (
    <div className="rounded-lg border border-border bg-card/72 px-3.5 py-2.5 min-w-0">
      <div className="terminal-title text-[9px]">{label}</div>
      <div className={`num mt-0.5 text-[15px] font-bold leading-tight truncate ${toneClass}`}>{value}</div>
      {sub ? <div className="num text-[9px] text-muted-foreground/50 truncate">{sub}</div> : null}
    </div>
  );
}

/**
 * The dashboard's headline numbers. Nulls render em-dashes — an unknowable
 * figure is never a zero — and partial pricing coverage is said out loud in
 * the unrealized cell's subline rather than silently absorbed.
 */
export function NumbersStrip({ strip }: { strip: StripData }) {
  const dayTone =
    strip.dayChangeUsd == null ? "muted" : strip.dayChangeUsd >= 0 ? "positive" : "negative";
  const realizedTone =
    strip.realizedPnl == null ? "muted" : strip.realizedPnl >= 0 ? "positive" : "negative";
  const unrealTone =
    strip.unrealizedPnl == null ? "muted" : strip.unrealizedPnl >= 0 ? "positive" : "negative";
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
      <StripCell
        label="Net worth"
        value={strip.netWorthUsd != null ? formatUsdCompactMicro(strip.netWorthUsd) : EM_DASH}
        sub={
          strip.nftValueUsd != null && strip.nftValueUsd > 0
            ? `incl. ${formatUsdCompactMicro(strip.nftValueUsd)} NFT est.`
            : null
        }
      />
      <StripCell
        label="Day's gain"
        value={strip.dayChangeUsd != null ? signedUsd(strip.dayChangeUsd) : EM_DASH}
        tone={dayTone}
        sub={strip.dayChangePct != null ? formatDelta(strip.dayChangePct * 100) : null}
      />
      <StripCell
        label="Realized PnL"
        value={strip.realizedPnl != null ? signedUsd(strip.realizedPnl) : EM_DASH}
        tone={realizedTone}
        sub="lifetime, verified on-chain"
      />
      <StripCell
        label="Unrealized PnL"
        value={strip.unrealizedPnl != null ? signedUsd(strip.unrealizedPnl) : EM_DASH}
        tone={unrealTone}
        sub={
          strip.unpricedPositions > 0
            ? `${strip.pricedPositions} of ${strip.pricedPositions + strip.unpricedPositions} positions priced`
            : strip.pricedPositions > 0
              ? `${strip.pricedPositions} open position${strip.pricedPositions !== 1 ? "s" : ""}`
              : null
        }
      />
      <StripCell
        label="Cost basis"
        value={strip.costBasisUsd != null ? formatUsdCompactMicro(strip.costBasisUsd) : EM_DASH}
        sub="open positions, seen buys"
      />
    </div>
  );
}

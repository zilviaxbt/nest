"use client";

import { useMemo } from "react";
import type { Trade } from "@/lib/types";
import { tokenDisplayName } from "@/lib/utils";
import { shouldReversePair } from "@/lib/pair-reverse";
import { formatUsdCompactCents, toFiniteNumber } from "@/lib/format";
import { MINUS } from "@/lib/market-format";

export const FLOW_WINDOWS = [
  { ms: 10_000, label: "10S" },
  { ms: 60_000, label: "1M" },
  { ms: 300_000, label: "5M" },
  { ms: 900_000, label: "15M" },
  { ms: 1_800_000, label: "30M" },
  { ms: 3_600_000, label: "1H" },
  { ms: 14_400_000, label: "4H" },
  { ms: 86_400_000, label: "24H" },
] as const;

export type FlowWindowMs = (typeof FLOW_WINDOWS)[number]["ms"];

/** Default window shown on first render. */
export const DEFAULT_FLOW_WINDOW_MS: FlowWindowMs = 10_000;

function filterTradesByWindow(trades: Trade[], windowMs: FlowWindowMs): Trade[] {
  const cutoff = Date.now() - windowMs;
  return trades.filter((t) => {
    if (!t.created_at) return false;
    return new Date(t.created_at).getTime() >= cutoff;
  });
}

/**
 * Buy/sell pressure bar over a selectable time window (Aurora grammar:
 * market voice in .num + positive/negative tokens; the bar itself is the
 * depth convention — bid side in positive over a negative track. Data
 * updates SNAP — width carries information, so it never eases).
 *
 * Used both on the Live Feed (all pools) and on the pair detail page scoped to a
 * single token's swaps. When `reversed` is provided, buy/sell classification
 * uses that orientation (so it matches the page's swap table); otherwise it is
 * inferred per-trade from the token symbols.
 */
export function SwapFlowBar({
  trades,
  windowMs,
  onWindowChange,
  reversed: reversedOverride,
  className = "",
}: {
  trades: Trade[];
  windowMs: FlowWindowMs;
  onWindowChange: (ms: FlowWindowMs) => void;
  reversed?: boolean;
  className?: string;
}) {
  const windowTrades = useMemo(() => filterTradesByWindow(trades, windowMs), [trades, windowMs]);

  const stats = useMemo(() => {
    let buys = 0, sells = 0, buyVol = 0, sellVol = 0;

    for (const t of windowTrades) {
      const rawAmt0 = toFiniteNumber(t.swap_token_0_amt);
      const usd = Math.abs(toFiniteNumber(t.usd_volume) || 0);
      const reversed =
        reversedOverride ??
        shouldReversePair(
          tokenDisplayName(t.swap_token_0_name ?? null),
          tokenDisplayName(t.swap_token_1_name ?? null),
        );
      const baseAmt = reversed ? toFiniteNumber(t.swap_token_1_amt) : rawAmt0;
      const isBuy =
        t.tx_subtype === "buy" || t.tx_subtype === "sell"
          ? t.tx_subtype === "buy"
          : baseAmt != null && baseAmt > 0;

      if (isBuy) { buys++; buyVol += usd; }
      else { sells++; sellVol += usd; }
    }

    return { buys, sells, buyVol, sellVol };
  }, [windowTrades, reversedOverride]);

  const total = stats.buyVol + stats.sellVol;
  const buyPct = total > 0 ? (stats.buyVol / total) * 100 : 50;
  const netFlow = stats.buyVol - stats.sellVol;
  const flowLabel = FLOW_WINDOWS.find((w) => w.ms === windowMs)?.label ?? "10S";

  return (
    <div className={`rounded border border-border bg-card px-4 py-3 ${className}`}>
      {/* Compact stats row */}
      <div className="mb-2 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="terminal-title">{flowLabel} flow</span>
            {/* Control-level segmented control per the component grammar. */}
            <div
              className="inline-flex items-center rounded border border-border p-0.5"
              role="tablist"
              aria-label="Flow time window"
            >
              {FLOW_WINDOWS.map((w) => {
                const active = w.ms === windowMs;
                return (
                  <button
                    key={w.ms}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => onWindowChange(w.ms)}
                    className={`num h-6 rounded px-1.5 text-[10px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                      active
                        ? "bg-secondary text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {w.label}
                  </button>
                );
              })}
            </div>
          </div>
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-positive" aria-hidden />
            <span className="num text-xs font-semibold text-positive-text">{formatUsdCompactCents(stats.buyVol)}</span>
            <span className="num text-[9px] text-muted-foreground/60">({stats.buys})</span>
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-negative" aria-hidden />
            <span className="num text-xs font-semibold text-negative-text">{formatUsdCompactCents(stats.sellVol)}</span>
            <span className="num text-[9px] text-muted-foreground/60">({stats.sells})</span>
          </span>
        </div>
        <span className={`num text-[10px] font-semibold ${netFlow >= 0 ? "text-positive-text" : "text-negative-text"}`}>
          Net {netFlow >= 0 ? "+" : MINUS}{formatUsdCompactCents(Math.abs(netFlow))}
        </span>
      </div>

      {/* Pressure bar — depth convention: bid side positive over a negative track. */}
      <div className="relative h-2 overflow-hidden rounded bg-negative/25">
        <div
          className="absolute inset-y-0 left-0 bg-positive/60"
          style={{ width: `${buyPct}%` }}
        />
      </div>
      <div className="mt-1 flex items-center justify-between">
        <span className="num text-[9px] text-positive-text/70">{buyPct.toFixed(0)}% buys</span>
        <span className="num text-[9px] text-muted-foreground/50">{windowTrades.length} swaps</span>
        <span className="num text-[9px] text-negative-text/70">{(100 - buyPct).toFixed(0)}% sells</span>
      </div>
    </div>
  );
}

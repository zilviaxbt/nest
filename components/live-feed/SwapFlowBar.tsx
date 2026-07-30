"use client";

import { useMemo } from "react";
import type { Trade } from "@/lib/types";
import { tokenDisplayName } from "@/lib/utils";
import { shouldReversePair } from "@/lib/pair-reverse";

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

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}

function formatUsd(n: number | null): string {
  if (n == null || n === 0) return "—";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (n >= 0.01) return "$" + n.toFixed(2);
  return "<$0.01";
}

function filterTradesByWindow(trades: Trade[], windowMs: FlowWindowMs): Trade[] {
  const cutoff = Date.now() - windowMs;
  return trades.filter((t) => {
    if (!t.created_at) return false;
    return new Date(t.created_at).getTime() >= cutoff;
  });
}

/**
 * Buy/sell pressure bar over a selectable time window.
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
      const rawAmt0 = toNum(t.swap_token_0_amt);
      const usd = Math.abs(toNum(t.usd_volume) || 0);
      const reversed =
        reversedOverride ??
        shouldReversePair(
          tokenDisplayName(t.swap_token_0_name ?? null),
          tokenDisplayName(t.swap_token_1_name ?? null),
        );
      const baseAmt = reversed ? toNum(t.swap_token_1_amt) : rawAmt0;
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
    <div className={`rounded-lg border border-border/40 bg-card/40 px-4 py-3 ${className}`}>
      {/* Compact stats row */}
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-muted-foreground/50 uppercase tracking-wider font-medium">
              {flowLabel} Flow
            </span>
            <div
              className="flex items-center gap-0.5 rounded-md bg-white/[0.03] border border-border/40 p-0.5"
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
                    className={`px-1.5 py-0.5 rounded text-[10px] font-semibold transition-colors ${
                      active
                        ? "bg-white/10 text-foreground"
                        : "text-muted-foreground/50 hover:text-muted-foreground"
                    }`}
                  >
                    {w.label}
                  </button>
                );
              })}
            </div>
          </div>
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-green-400" />
            <span className="text-xs font-semibold text-green-400 tabular-nums">{formatUsd(stats.buyVol)}</span>
            <span className="text-[9px] text-muted-foreground/40 tabular-nums">({stats.buys})</span>
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-red-400" />
            <span className="text-xs font-semibold text-red-400 tabular-nums">{formatUsd(stats.sellVol)}</span>
            <span className="text-[9px] text-muted-foreground/40 tabular-nums">({stats.sells})</span>
          </span>
        </div>
        <span className={`text-[10px] font-bold tabular-nums ${netFlow >= 0 ? "text-green-400" : "text-red-400"}`}>
          Net: {netFlow >= 0 ? "+" : "-"}{formatUsd(Math.abs(netFlow))}
        </span>
      </div>

      {/* Pressure bar */}
      <div className="relative h-2 rounded-full overflow-hidden bg-red-500/20">
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-green-500 to-green-400 transition-all duration-700"
          style={{ width: `${buyPct}%` }}
        />
      </div>
      <div className="flex items-center justify-between mt-1">
        <span className="text-[9px] text-green-400/50 tabular-nums">{buyPct.toFixed(0)}% buys</span>
        <span className="text-[9px] text-muted-foreground/30 tabular-nums">{windowTrades.length} swaps</span>
        <span className="text-[9px] text-red-400/50 tabular-nums">{(100 - buyPct).toFixed(0)}% sells</span>
      </div>
    </div>
  );
}

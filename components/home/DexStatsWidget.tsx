"use client";

import { formatUsdCompactPlain } from "@/lib/format";

type DexStatsWidgetProps = {
  tvl?: number;
  vol24h?: number;
  ready?: boolean;
};

const EM_DASH = "—";

/**
 * Presentational TVL / Vol strip — data comes from the shared home pools
 * fetch. Aurora chip grammar: h-6 hairline chips, .terminal-title labels,
 * mono numbers via .num. Numbers never skeleton — em-dash until real.
 */
export function DexStatsWidget({ tvl, vol24h, ready = true }: DexStatsWidgetProps) {
  const value = (v?: number) =>
    ready && v != null ? formatUsdCompactPlain(v) : EM_DASH;

  return (
    <div className="ml-auto flex shrink-0 items-center gap-2">
      <div className="flex h-6 items-center gap-1.5 rounded border border-border bg-card/60 px-2">
        <span className="terminal-title">TVL</span>
        <span className="num text-[11px] text-foreground">{value(tvl)}</span>
      </div>

      <div className="flex h-6 items-center gap-1.5 rounded border border-border bg-card/60 px-2">
        <span className="terminal-title">Vol 24h</span>
        <span className="num text-[11px] text-foreground">{value(vol24h)}</span>
      </div>
    </div>
  );
}

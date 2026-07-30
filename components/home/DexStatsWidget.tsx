"use client";

import { formatUsdCompactPlain } from "@/lib/format";

type DexStatsWidgetProps = {
  tvl?: number;
  vol24h?: number;
  ready?: boolean;
};

/** Presentational TVL / Vol strip — data comes from the shared home pools fetch. */
export function DexStatsWidget({ tvl, vol24h, ready = true }: DexStatsWidgetProps) {
  if (!ready && tvl == null && vol24h == null) return null;

  return (
    <div className="flex items-center gap-2 ml-auto shrink-0">
      <div className="flex items-center gap-2 rounded-md border border-border/40 bg-card/40 px-3 py-1.5">
        <div className="flex h-5 w-5 items-center justify-center rounded bg-emerald-500/10">
          <svg className="h-3 w-3 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
          </svg>
        </div>
        <span className="text-[10px] text-muted-foreground/60 uppercase tracking-wider font-medium">TVL</span>
        <span className="text-xs font-bold text-foreground tabular-nums">{tvl != null ? formatUsdCompactPlain(tvl) : "—"}</span>
      </div>

      <div className="flex items-center gap-2 rounded-md border border-border/40 bg-card/40 px-3 py-1.5">
        <div className="flex h-5 w-5 items-center justify-center rounded bg-primary/10">
          <svg className="h-3 w-3 text-primary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 3v18h18" />
            <path d="M7 16l4-8 4 5 5-9" />
          </svg>
        </div>
        <span className="text-[10px] text-muted-foreground/60 uppercase tracking-wider font-medium">Vol 24h</span>
        <span className="text-xs font-bold text-primary tabular-nums">{vol24h != null ? formatUsdCompactPlain(vol24h) : "—"}</span>
      </div>
    </div>
  );
}

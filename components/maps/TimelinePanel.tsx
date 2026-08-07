"use client";

import { formatTimestamp, shortenAddress } from "@/lib/maps/format";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import type { TransferRecord } from "@/lib/maps/types";

/**
 * Bottom timeline — recent indexed transfers for the active wallet or token view.
 */
export function TimelinePanel({ height }: { height: number }) {
  const { walletDetails, tokenDetails, viewMode } = useNestMaps();

  const transfers: TransferRecord[] =
    viewMode === "token"
      ? (tokenDetails?.recentTransfers ?? [])
      : (walletDetails?.recentTransfers ?? []);

  const sorted = [...transfers].sort((a, b) => b.timestamp - a.timestamp).slice(0, 16);

  return (
    <div
      style={{ height }}
      className="shrink-0 border-t border-border bg-card"
    >
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between border-b border-border px-4 py-2">
          <h3 className="terminal-title">Timeline</h3>
          <span className="font-mono text-[10px] text-muted-foreground">
            {sorted.length ? `${sorted.length} recent` : "No activity yet"}
          </span>
        </div>

        {sorted.length === 0 ? (
          <div className="flex flex-1 items-center justify-center px-4">
            <p className="text-[11px] text-muted-foreground">
              Transfer history appears here once indexed activity is available.
            </p>
          </div>
        ) : (
          <div className="relative flex-1 overflow-x-auto overflow-y-hidden px-4 py-3">
            <div className="absolute left-8 right-8 top-1/2 h-px bg-border" />
            <div className="relative flex h-full min-w-max items-center gap-6">
              {sorted.map((tx) => (
                <button
                  key={tx.id}
                  type="button"
                  title={tx.hash}
                  className="group relative flex w-28 shrink-0 flex-col items-center gap-2 text-center focus-visible:outline-none [&:focus-visible>div]:border-primary/60"
                >
                  {/* Egg-dot event marker — flat, no glow, no hover transform */}
                  <span className="relative z-10 h-2.5 w-2.5 rounded-full bg-primary" />
                  <div className="rounded border border-border/50 bg-background/80 px-2 py-1.5 text-[10px] transition-colors duration-150 group-hover:border-foreground/25">
                    <p className="font-medium text-foreground">{tx.tokenSymbol ?? "Transfer"}</p>
                    <p className="mt-0.5 font-mono text-muted-foreground">
                      {shortenAddress(tx.from, 3, 3)} → {shortenAddress(tx.to, 3, 3)}
                    </p>
                    <p className="num mt-0.5 text-muted-foreground">{formatTimestamp(tx.timestamp)}</p>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

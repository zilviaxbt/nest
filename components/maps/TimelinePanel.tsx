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
      className="shrink-0 border-t border-white/8 bg-[hsl(222_32%_6%/0.95)] backdrop-blur-xl"
    >
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between border-b border-white/8 px-4 py-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-white/40">
            Timeline
          </h3>
          <span className="text-[10px] text-white/35">
            {sorted.length ? `${sorted.length} recent` : "No activity yet"}
          </span>
        </div>

        {sorted.length === 0 ? (
          <div className="flex flex-1 items-center justify-center px-4">
            <p className="text-[11px] text-white/35">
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
                  className="group relative flex w-28 shrink-0 flex-col items-center gap-2 text-center"
                >
                  <span className="relative z-10 h-2.5 w-2.5 rounded-full bg-primary shadow-[0_0_10px_rgba(245,158,11,0.35)] transition-transform group-hover:scale-125" />
                  <div className="rounded-lg border border-border/50 bg-background/80 px-2 py-1.5 text-[10px] shadow-sm">
                    <p className="font-medium text-foreground">{tx.tokenSymbol ?? "Transfer"}</p>
                    <p className="mt-0.5 text-muted-foreground">
                      {shortenAddress(tx.from, 3, 3)} → {shortenAddress(tx.to, 3, 3)}
                    </p>
                    <p className="mt-0.5 text-primary/80">{formatTimestamp(tx.timestamp)}</p>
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

"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { Activity, Radio } from "lucide-react";
import type { TxSummary } from "@/lib/explorer/types";
import { formatNative } from "@/lib/explorer/format";
import { explorerFlags } from "@/lib/explorer/flags";
import { usePoll } from "@/lib/hooks/usePoll";
import { cn } from "@/lib/utils";
import { StatusBadge } from "./ui/badges";
import { BlockAge } from "./ui/BlockAge";

/**
 * Live transaction stream via polling the BFF (graceful, no WebSocket needed).
 * Only renders real indexed transactions — never fabricated activity.
 * Polling pauses while the tab is hidden (usePoll) and while toggled off.
 */
export function LiveActivity({ initial, nativeSymbol = "ETH" }: { initial: TxSummary[]; nativeSymbol?: string }) {
  const [txs, setTxs] = useState<TxSummary[]>(initial);
  const [live, setLive] = useState(explorerFlags.liveActivity);
  // Rows whose entrance flash is currently running; entries are removed by the
  // row's onAnimationEnd so a class toggle (not a key remount) can retrigger
  // the animation for later arrivals — same idiom as PairTable.
  const [flashing, setFlashing] = useState<Set<string>>(new Set());
  const knownHashes = useRef<Set<string>>(new Set(initial.map((t) => t.hash)));

  usePoll(
    async () => {
      try {
        const res = await fetch("/api/explorer/transactions?limit=15", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (!Array.isArray(data.items)) return;
        const items = data.items as TxSummary[];
        const fresh = items.filter((t) => !knownHashes.current.has(t.hash));
        knownHashes.current = new Set(items.map((t) => t.hash));
        setTxs(items);
        if (fresh.length) {
          setFlashing((prev) => {
            const next = new Set(prev);
            for (const t of fresh) next.add(t.hash);
            return next;
          });
        }
      } catch {
        /* ignore transient errors */
      }
    },
    { intervalMs: 8000, immediate: false, enabled: live },
  );

  return (
    <div>
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Activity className="h-4 w-4 text-primary" /> Live activity
        </div>
        <button
          type="button"
          onClick={() => setLive((l) => !l)}
          title={live ? "Pause the live stream" : "Resume the live stream"}
          className={cn(
            "inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 transition-colors",
            live ? "bg-success/10 text-success ring-success/30" : "bg-muted text-muted-foreground ring-border",
          )}
        >
          <Radio className={cn("h-3 w-3", live && "motion-safe:animate-pulse")} /> {live ? "Live" : "Paused"}
        </button>
      </div>
      <ul className="space-y-1">
        {txs.map((t) => (
          <li
            key={t.hash}
            className={cn("rounded-lg", flashing.has(t.hash) && "animate-trade-flash")}
            onAnimationEnd={
              flashing.has(t.hash)
                ? (e) => {
                    if (e.animationName !== "trade-flash") return;
                    setFlashing((prev) => {
                      if (!prev.has(t.hash)) return prev;
                      const next = new Set(prev);
                      next.delete(t.hash);
                      return next;
                    });
                  }
                : undefined
            }
          >
            <Link
              href={`/explorer/tx/${t.hash}`}
              className="group flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-accent/30"
            >
              <span className="font-mono text-primary group-hover:underline">{t.hash.slice(0, 10)}…</span>
              {t.methodName && <span className="truncate rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{t.methodName}</span>}
              <span className="ml-auto tabular-nums text-muted-foreground">{t.value !== "0" ? formatNative(t.value, nativeSymbol, 3) : ""}</span>
              <StatusBadge status={t.status} />
              <BlockAge ts={t.ts} className="min-w-14 shrink-0 text-right text-muted-foreground" />
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

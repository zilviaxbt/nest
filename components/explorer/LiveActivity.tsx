"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Activity, Radio } from "lucide-react";
import type { TxSummary } from "@/lib/explorer/types";
import { formatNative, timeAgo } from "@/lib/explorer/format";
import { explorerFlags } from "@/lib/explorer/flags";
import { cn } from "@/lib/utils";
import { StatusBadge } from "./ui/badges";

/**
 * Live transaction stream via polling the BFF (graceful, no WebSocket needed).
 * Only renders real indexed transactions — never fabricated activity.
 */
export function LiveActivity({ initial, nativeSymbol = "ETH" }: { initial: TxSummary[]; nativeSymbol?: string }) {
  const [txs, setTxs] = useState<TxSummary[]>(initial);
  const [live, setLive] = useState(explorerFlags.liveActivity);
  const newest = useRef(initial[0]?.hash);

  useEffect(() => {
    if (!live) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await fetch("/api/explorer/transactions?limit=15", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && Array.isArray(data.items)) {
          newest.current = data.items[0]?.hash;
          setTxs(data.items);
        }
      } catch {
        /* ignore */
      }
    };
    const id = setInterval(tick, 8000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [live]);

  return (
    <div>
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Activity className="h-4 w-4 text-primary" /> Live activity
        </div>
        <button
          type="button"
          onClick={() => setLive((l) => !l)}
          className={cn(
            "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1",
            live ? "bg-success/10 text-success ring-success/30" : "bg-muted text-muted-foreground ring-border",
          )}
        >
          <Radio className={cn("h-3 w-3", live && "animate-pulse")} /> {live ? "Live" : "Paused"}
        </button>
      </div>
      <ul className="space-y-1">
        {txs.map((t) => (
          <li key={t.hash} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-accent/30">
            <Link href={`/explorer/tx/${t.hash}`} className="font-mono text-primary hover:underline">{t.hash.slice(0, 10)}…</Link>
            {t.methodName && <span className="truncate rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{t.methodName}</span>}
            <span className="ml-auto tabular-nums text-muted-foreground">{t.value !== "0" ? formatNative(t.value, nativeSymbol, 3) : ""}</span>
            <StatusBadge status={t.status} />
            <span className="w-14 shrink-0 text-right text-muted-foreground" suppressHydrationWarning>{timeAgo(t.ts)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

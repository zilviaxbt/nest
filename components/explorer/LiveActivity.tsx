"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Radio } from "lucide-react";
import type { TxSummary } from "@/lib/explorer/types";
import { formatNative, shortenHash } from "@/lib/explorer/format";
import { explorerFlags } from "@/lib/explorer/flags";
import { usePoll } from "@/lib/hooks/usePoll";
import { cn } from "@/lib/utils";
import { WidgetDataAge } from "@/components/mynest/WidgetDataAge";
import { StatusBadge } from "./ui/badges";
import { BlockAge } from "./ui/BlockAge";

/**
 * Live transaction stream via polling the BFF (graceful, no WebSocket needed).
 * Only renders real indexed transactions — never fabricated activity.
 * Polling pauses while the tab is hidden (usePoll) and while toggled off.
 *
 * Trust chrome (Aurora Wave 4): the header carries a data-age tick off this
 * feed's own fetch stamp — the counting tick IS the liveness proof, nothing
 * pulses. The tick keeps counting while paused: the data on screen really is
 * aging, and past the budget it honestly reads "stale".
 */

/** Poll cadence is load-bearing (explorer pollers stay untouched). */
const POLL_MS = 8000;
/** Freshness budget: three missed windows reads as stale. */
const FRESHNESS_BUDGET_MS = 30_000;

/* Module-level fetch stamp (the TapeTelemetry/WidgetDataAge convention):
   updated even when the payload is unchanged — the tick measures the pipe,
   not the market — and read through a getter on every 1s tick. */
let lastFetchMs: number | null = null;
const getLiveActivityLastFetch = () => lastFetchMs;

export function LiveActivity({ initial, nativeSymbol = "ETH" }: { initial: TxSummary[]; nativeSymbol?: string }) {
  const [txs, setTxs] = useState<TxSummary[]>(initial);
  const [live, setLive] = useState(explorerFlags.liveActivity);
  // Rows whose entrance flash is currently running; entries are removed by the
  // row's onAnimationEnd so a class toggle (not a key remount) can retrigger
  // the animation for later arrivals — same idiom as PairTable.
  const [flashing, setFlashing] = useState<Set<string>>(new Set());
  const knownHashes = useRef<Set<string>>(new Set(initial.map((t) => t.hash)));

  // The server-rendered payload is fresh at mount (the route is
  // force-dynamic) — stamp it so the tick starts truthful instead of blank.
  useEffect(() => {
    if (lastFetchMs == null) lastFetchMs = Date.now();
  }, []);

  usePoll(
    async () => {
      try {
        const res = await fetch("/api/explorer/transactions?limit=15", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (!Array.isArray(data.items)) return;
        lastFetchMs = Date.now();
        const items = data.items as TxSummary[];
        const fresh = items.filter((t) => !knownHashes.current.has(t.hash));
        // A payload with ZERO overlap is a resync (lagging indexer, cursor
        // jump), not fifteen new transactions — flashing the whole panel
        // reads as an alarm. Only incremental arrivals spark.
        const isResync = fresh.length === items.length && items.length > 1;
        knownHashes.current = new Set(items.map((t) => t.hash));
        setTxs(items);
        if (fresh.length && !isResync) {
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
    { intervalMs: POLL_MS, immediate: false, enabled: live },
  );

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="terminal-title">Live activity</h2>
        <div className="flex items-center gap-2">
          <WidgetDataAge
            getLastUpdated={getLiveActivityLastFetch}
            budgetMs={FRESHNESS_BUDGET_MS}
            label="activity feed"
          />
          <button
            type="button"
            onClick={() => setLive((l) => !l)}
            aria-pressed={live}
            title={live ? "Pause the live stream" : "Resume the live stream"}
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded border px-2 font-mono text-[11px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
              live
                ? "border-success/30 bg-success/10 text-success"
                : "border-border bg-card/60 text-muted-foreground hover:border-foreground/25",
            )}
          >
            <Radio className="h-3 w-3" /> {live ? "Live" : "Paused"}
          </button>
        </div>
      </div>
      <ul className="space-y-1">
        {txs.map((t) => (
          <li
            key={t.hash}
            className={cn("rounded", flashing.has(t.hash) && "animate-trade-flash")}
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
              title={t.hash}
              className="group flex items-center gap-2 rounded px-2 py-1.5 text-[12px] transition-colors duration-150 hover:bg-primary/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <span className="font-mono text-primary group-hover:underline">{shortenHash(t.hash, 4)}</span>
              {t.methodName && (
                <span className="truncate rounded border border-border bg-card/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {t.methodName}
                </span>
              )}
              <span className="num ml-auto text-muted-foreground">
                {t.value !== "0" ? formatNative(t.value, nativeSymbol, 3) : ""}
              </span>
              <StatusBadge status={t.status} />
              <BlockAge ts={t.ts} className="num min-w-14 shrink-0 text-right text-muted-foreground" />
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

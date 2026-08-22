"use client";

import { useEffect, useState } from "react";
import { EM_DASH } from "@/lib/format";
import { getLiveTradesLastFetch } from "@/lib/hooks/useLiveTrades";

/**
 * The Tape's right end-cap telemetry chip (docs/AURORA.md → "Navigation
 * shell" → THE TAPE): platform truth in mono 9/10px — block height and feed
 * age. Real data only: both values come from the live-trades feed upstream;
 * absent data renders the em dash (numbers never skeleton). Gas has no real
 * source yet, so it does not render at all ("every control is real or
 * absent").
 *
 * Liveness is proven by the counting age tick, never by pulsing — past the
 * freshness budget the readout flips to "stale" in text-destructive with no
 * animation (the WidgetFrame data-age convention).
 *
 * Hydration safety: the clock state starts null, so the server and the first
 * client render both show the em dash; the tick starts in an effect.
 */

/** Feed poll is 15s (useLiveTrades) — four missed windows reads as stale. */
const FEED_STALE_MS = 60_000;

export function TapeTelemetry({
  blockHeight,
  lastPrintMs,
}: {
  /** Highest block seen in the feed, or null before data lands. */
  blockHeight: number | null;
  /** Epoch ms of the newest print — pre-trades fallback only. */
  lastPrintMs: number | null;
}) {
  const [nowMs, setNowMs] = useState<number | null>(null);
  // FEED measures the pipe, not the market: a quiet market with a healthy
  // 15s poll must read "14s", never "stale". The poll timestamp lives in a
  // module var (updated even when payloads are unchanged, which triggers no
  // re-render), so it is re-read on every 1s tick rather than taken as a prop.
  const [fetchMs, setFetchMs] = useState<number | null>(null);

  useEffect(() => {
    const update = () => {
      setNowMs(Date.now());
      setFetchMs(getLiveTradesLastFetch());
    };
    update();
    const timer = setInterval(() => {
      // Backgrounded tabs skip the churn; the next visible tick corrects.
      if (document.visibilityState === "hidden") return;
      update();
    }, 1_000);
    return () => clearInterval(timer);
  }, []);

  const sourceMs = fetchMs ?? lastPrintMs;
  const ageMs =
    nowMs != null && sourceMs != null ? Math.max(0, nowMs - sourceMs) : null;
  const stale = ageMs != null && ageMs > FEED_STALE_MS;
  const ageText =
    ageMs == null
      ? EM_DASH
      : ageMs < 60_000
        ? `${Math.floor(ageMs / 1_000)}s`
        : `${Math.floor(ageMs / 60_000)}m`;

  return (
    <div className="hidden h-6 shrink-0 items-center gap-2 rounded border border-border/60 bg-card/60 px-2 md:flex">
      <span className="flex items-baseline gap-1">
        <span className="font-mono text-[9px] uppercase tracking-[0.1em] text-muted-foreground/60">
          blk
        </span>
        <span className="num text-[10px] text-muted-foreground">
          {blockHeight != null ? blockHeight.toLocaleString("en-US") : EM_DASH}
        </span>
      </span>
      <span aria-hidden className="h-3 w-px bg-border/60" />
      <span className="flex items-baseline gap-1">
        <span className="font-mono text-[9px] uppercase tracking-[0.1em] text-muted-foreground/60">
          feed
        </span>
        <span className={`num text-[10px] ${stale ? "text-destructive" : "text-muted-foreground"}`}>
          {stale ? "stale" : ageText}
        </span>
      </span>
    </div>
  );
}

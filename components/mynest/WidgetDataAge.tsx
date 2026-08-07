"use client";

import { useEffect, useState } from "react";
import { EM_DASH } from "@/lib/format";

/**
 * WidgetDataAge — the per-widget data-age tick (docs/AURORA.md → "Widget
 * chrome" TITLE BAR, and "New features" P0 data-age ticks): a counting mono
 * readout of the seconds since the widget's feed last delivered a payload.
 *
 * Trust rules (the TradesAgeTick / TapeTelemetry pattern, made shared):
 *  - the counting tick IS the liveness proof — nothing pulses, ever;
 *  - each widget declares a freshnessBudgetMs; past it the tick reads
 *    "stale" in text-destructive, with no animation;
 *  - before any payload lands the tick shows the em dash (numbers never
 *    skeleton), and a widget with no real feed renders NO tick at all —
 *    every control is real or absent.
 *
 * The stamp is read through a getter because feed timestamps live in module
 * vars (updated even when payloads are unchanged, which triggers no
 * re-render) — they must be re-read on every 1s tick, not taken as a prop.
 *
 * Hydration safety: clock state starts null so server and first client render
 * both show the em dash; the interval starts in an effect.
 */

/** A widget's real feed: a module-level stamp getter plus its declared budget. */
export interface WidgetFeedSpec {
  /** Epoch ms of the feed's last successful delivery, or null before data. */
  getLastUpdated: () => number | null;
  /** Freshness budget — past this the tick reads "stale". */
  budgetMs: number;
  /** Feed name for the tooltip/aria label, e.g. "trades feed". */
  label?: string;
}

/**
 * Pure readout decision — exported for the stale-simulation test
 * (WidgetDataAge.test.ts): em dash before data, counting seconds → minutes →
 * hours inside the budget, "stale" past it.
 */
export function feedAgeReadout(
  nowMs: number | null,
  lastUpdatedMs: number | null,
  budgetMs: number
): { text: string; stale: boolean } {
  if (nowMs == null || lastUpdatedMs == null) {
    return { text: EM_DASH, stale: false };
  }
  const ageMs = Math.max(0, nowMs - lastUpdatedMs);
  if (ageMs > budgetMs) return { text: "stale", stale: true };
  if (ageMs < 60_000) return { text: `${Math.floor(ageMs / 1_000)}s`, stale: false };
  if (ageMs < 3_600_000) return { text: `${Math.floor(ageMs / 60_000)}m`, stale: false };
  return { text: `${Math.floor(ageMs / 3_600_000)}h`, stale: false };
}

export function WidgetDataAge({ getLastUpdated, budgetMs, label }: WidgetFeedSpec) {
  const [nowMs, setNowMs] = useState<number | null>(null);
  const [fetchMs, setFetchMs] = useState<number | null>(null);

  useEffect(() => {
    const update = () => {
      setNowMs(Date.now());
      setFetchMs(getLastUpdated());
    };
    update();
    const id = setInterval(() => {
      // Backgrounded dashboards skip the churn; the next visible tick corrects.
      if (document.visibilityState === "hidden") return;
      update();
    }, 1_000);
    return () => clearInterval(id);
  }, [getLastUpdated]);

  const { text, stale } = feedAgeReadout(nowMs, fetchMs, budgetMs);
  const feedName = label ?? "feed";

  return (
    <span
      className={`num text-[9px] ${stale ? "text-destructive" : "text-muted-foreground"}`}
      title={
        stale
          ? `The ${feedName} is older than its ${Math.round(budgetMs / 1_000)}s budget`
          : `Time since the ${feedName} last delivered`
      }
      aria-label={`${feedName} age: ${text}`}
    >
      {text}
    </span>
  );
}

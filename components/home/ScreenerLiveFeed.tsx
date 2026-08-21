"use client";

/**
 * The MyNest Live Feed widget, seated on /screener below the swap panel
 * (owner request 2026-08-21). Exact same organism — WidgetFrame chrome, the
 * shared live-trades poller, the widget's own view prefs (min-size / sort /
 * claimed-only are stored under the widget's key, so preferences carry
 * between MyNest and here) — only the ROWS preference is screener-local,
 * because on MyNest rows size the dashboard grid and here they just size
 * this card.
 */

import { useEffect, useState } from "react";
import { WidgetFrame } from "@/components/mynest/WidgetFrame";
import { LiveFeedWidget } from "@/components/mynest/LiveFeedWidget";
import { getLiveTradesLastFetch } from "@/lib/hooks/useLiveTrades";
import type { LiveFeedRows } from "@/app/swap/MyNestClient";

const ROWS_KEY = "screener-livefeed-rows-v1";
/** Same freshness budget the MyNest frame gives the trades feed. */
const LIVE_FEED_BUDGET_MS = 60_000;

export function ScreenerLiveFeed() {
  const [rows, setRows] = useState<LiveFeedRows>(10);

  useEffect(() => {
    try {
      const stored = Number(localStorage.getItem(ROWS_KEY));
      if (stored === 10 || stored === 20 || stored === 30) setRows(stored);
    } catch {
      /* storage unavailable — default stands */
    }
  }, []);

  const onRowsChange = (next: LiveFeedRows) => {
    setRows(next);
    try {
      localStorage.setItem(ROWS_KEY, String(next));
    } catch {
      /* storage unavailable — session-only */
    }
  };

  return (
    <WidgetFrame
      title="Live Feed"
      flush
      feed={{
        getLastUpdated: getLiveTradesLastFetch,
        budgetMs: LIVE_FEED_BUDGET_MS,
        label: "trades feed",
      }}
    >
      <LiveFeedWidget rows={rows} onRowsChange={onRowsChange} />
    </WidgetFrame>
  );
}

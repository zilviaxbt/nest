"use client";

/**
 * The MyNest Live Feed widget, seated on /screener below the swap panel
 * (owner request 2026-08-21). Exact same organism — WidgetFrame chrome, the
 * shared live-trades poller, the widget's own view prefs (min-size / sort /
 * claimed-only are stored under the widget's key, so preferences carry
 * between MyNest and here). Sizing differs by owner ruling 2026-08-26: no
 * row picker here — the card is a fixed 10-row window with the last 30
 * swaps loaded behind it, scrollable with the mouse wheel. (On MyNest the
 * rows pref stays: there it sizes the dashboard grid.)
 */

import { WidgetFrame } from "@/components/mynest/WidgetFrame";
import { LiveFeedWidget } from "@/components/mynest/LiveFeedWidget";
import { getLiveTradesLastFetch } from "@/lib/hooks/useLiveTrades";

/** Same freshness budget the MyNest frame gives the trades feed. */
const LIVE_FEED_BUDGET_MS = 60_000;

export function ScreenerLiveFeed() {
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
      {/* Back to 10 visible (owner ruling 2026-08-26, after trying 7) — the
          30-deep scroll buffer stays. */}
      <LiveFeedWidget viewport={{ rows: 10, buffer: 30 }} />
    </WidgetFrame>
  );
}

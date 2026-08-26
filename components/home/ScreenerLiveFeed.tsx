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

import Link from "next/link";
import { WidgetFrame } from "@/components/mynest/WidgetFrame";
import { LiveFeedWidget } from "@/components/mynest/LiveFeedWidget";

export function ScreenerLiveFeed() {
  return (
    /* Header chrome per owner rulings 2026-08-26: no maximize (the
       Open-full-feed link takes its slot), no frame tick (the widget's
       controls rail carries its own age now). */
    <WidgetFrame
      title="Live Feed"
      flush
      hideMaximize
      actions={
        <Link
          href="/terminal"
          className="flex items-center gap-1 rounded-sm px-1 text-[10px] font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          Open full feed
          <span aria-hidden>→</span>
        </Link>
      }
    >
      {/* 10 visible (owner ruling 2026-08-26, after trying 7 and 9) — the
          30-deep scroll buffer stays. */}
      <LiveFeedWidget viewport={{ rows: 10, buffer: 30 }} />
    </WidgetFrame>
  );
}

"use client";

/**
 * AlertsBell — the header bell (docs/AURORA.md → Navigation shell: "Alerts
 * bell with mono count badge (never a dot)"). Links to the Alerts Center;
 * the badge is the fired-and-unseen count in Geist Mono, absent at zero —
 * a number carries information, a dot only carries anxiety.
 */

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { getUnseenFiredCount, subscribeAlerts } from "@/lib/alerts/store";

function getServerCount(): number {
  return 0;
}

export function AlertsBell() {
  const unseen = useSyncExternalStore(subscribeAlerts, getUnseenFiredCount, getServerCount);
  const label = unseen > 0 ? `Alerts — ${unseen} unread` : "Alerts";

  return (
    <Link
      href="/notifications"
      title={label}
      aria-label={label}
      className="relative inline-flex h-8 w-8 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
    >
      <svg
        className="h-4 w-4"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
        <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      </svg>
      {unseen > 0 ? (
        <span className="num absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded bg-primary px-0.5 text-[9px] font-semibold leading-none text-primary-foreground">
          {unseen > 99 ? "99+" : unseen}
        </span>
      ) : null}
    </Link>
  );
}

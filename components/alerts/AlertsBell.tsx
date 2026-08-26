"use client";

/**
 * AlertsBell — the header bell (docs/AURORA.md → Navigation shell: "Alerts
 * bell with mono count badge (never a dot)"). Links to the Alerts Center;
 * the badge is the SERVER's unread count in Geist Mono, absent at zero —
 * a number carries information, a dot only carries anxiety.
 *
 * The count comes from lib/alerts/unread, one module-singleton poller shared by
 * every mount. It is silent by construction: no wallet, no timer; a connected
 * wallet with no stored session reads zero without touching the network, since
 * a background poll may never pop a signature request. The Alerts Center owns
 * the one place where authorization is asked for, on an explicit click.
 *
 * The bell is also where LIVE DELIVERY lands. v1 toasted the moment an alert
 * fired; with the engine server-side the count going up is the fire, so this
 * mount — the one component present on every page — subscribes to that rise and
 * speaks it (components/alerts/fired-toasts). It also runs the one-time cleanup
 * of v1's orphaned localStorage book, for the same reason: it is everywhere.
 */

import { useEffect } from "react";
import { announceFiredAlerts } from "@/components/alerts/fired-toasts";
import { purgeLegacyAlertsStorage } from "@/lib/alerts/legacy";
import { subscribeAlertsFired, useAlertsUnread } from "@/lib/alerts/unread";
import { useWallet } from "@/lib/wallet/context";

export function AlertsBell({
  onClick,
  expanded,
}: {
  /** Toggles the header's AlertsPanel popover (owner ruling 2026-08-26 —
   * the bell opens a mini panel like the watchlist star; the Center is one
   * more click via the panel's footer). */
  onClick: () => void;
  expanded: boolean;
}) {
  const { address } = useWallet();
  const unread = useAlertsUnread(address);
  const label = unread > 0 ? `Alerts — ${unread} unread` : "Alerts";

  useEffect(() => {
    purgeLegacyAlertsStorage();
  }, []);

  // One subscription for the app: the singleton publishes a rise at most once
  // per poll, and the toaster de-dupes by notification id.
  useEffect(() => subscribeAlertsFired((event) => void announceFiredAlerts(event)), []);

  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      className={`relative inline-flex h-8 w-8 items-center justify-center rounded-xl transition-colors ${
        expanded
          ? "bg-muted/60 text-foreground"
          : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
      }`}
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
      {unread > 0 ? (
        <span className="num absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded bg-primary px-0.5 text-[9px] font-semibold leading-none text-primary-foreground">
          {unread > 99 ? "99+" : unread}
        </span>
      ) : null}
    </button>
  );
}

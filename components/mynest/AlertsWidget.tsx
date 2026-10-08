"use client";

/**
 * Alerts widget (owner request 2026-08-26): the Alerts Center's inbox shrunk
 * to a dashboard cell — active-rule count, unread count, and the freshest
 * fired rows, each leading where its fire leads. READ-ONLY by design: the
 * Center owns every action (create, mute, dismiss), and — the bell's law —
 * a background surface may never pop a signature request, so with no stored
 * session this widget shows a quiet setup state instead of asking.
 */

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { BellRing } from "lucide-react";
import {
  AlertsRequestError,
  fetchAlertInbox,
  fetchAlertRules,
  readAlertsSessionToken,
} from "@/lib/alerts/client";
import {
  alertTargetName,
  toFiredView,
  type FiredAlertView,
} from "@/lib/alerts/display";
import { formatTimeAgo } from "@/lib/format";
import { usePoll } from "@/lib/hooks/usePoll";
import { useWallet } from "@/lib/wallet/context";

const ROWS = 6;
const POLL_MS = 30_000;

/** Epoch ms of the last good inbox payload — the frame tick's getter. */
let alertsWidgetLastFetchMs: number | null = null;
export function getAlertsWidgetLastFetch(): number | null {
  return alertsWidgetLastFetchMs;
}
/** Poll is 30s; two missed rounds (plus slack) reads stale. */
export const ALERTS_WIDGET_BUDGET_MS = 75_000;

/** Center-link chrome shared by every empty state. */
function CenterLink({ children }: { children: React.ReactNode }) {
  return (
    <Link
      href="/notifications"
      className="rgl-no-drag inline-flex h-8 items-center rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {children}
    </Link>
  );
}

function EmptyState({ line, cta }: { line: string; cta: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-4 py-6 text-center">
      <BellRing className="h-5 w-5 text-muted-foreground/50" />
      <p className="text-[12px] text-muted-foreground">{line}</p>
      <CenterLink>{cta}</CenterLink>
    </div>
  );
}

export function AlertsWidget() {
  const { address } = useWallet();
  const session = readAlertsSessionToken(address);

  const [fired, setFired] = useState<FiredAlertView[] | null>(null);
  const [ruleCount, setRuleCount] = useState<number | null>(null);
  const [sessionRejected, setSessionRejected] = useState(false);

  // A wallet/session change is a hard reset — never show one wallet's alerts
  // under another wallet's header while the first poll is in flight.
  useEffect(() => {
    setFired(null);
    setRuleCount(null);
    setSessionRejected(false);
  }, [session]);
  // The same rule for a read that left before the change: its reply bails.
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const load = useCallback(async () => {
    if (!session) return;
    try {
      const [inbox, rules] = await Promise.all([
        fetchAlertInbox(session, { limit: ROWS }),
        fetchAlertRules(session),
      ]);
      if (sessionRef.current !== session) return;
      alertsWidgetLastFetchMs = Date.now();
      setFired(inbox.notifications.map(toFiredView));
      setRuleCount(rules.rules.length);
      setSessionRejected(false);
    } catch (err) {
      if (sessionRef.current !== session) return;
      // An expired session downgrades to the setup state; anything else keeps
      // the last good rows (the blip rule every widget follows).
      if (err instanceof AlertsRequestError && (err.status === 401 || err.status === 403)) {
        setSessionRejected(true);
      }
    }
  }, [session]);

  usePoll(load, { intervalMs: POLL_MS });

  if (!address) {
    return (
      <EmptyState
        line="Connect a wallet to see your alerts here."
        cta="Open Alerts Center"
      />
    );
  }
  if (!session || sessionRejected) {
    return (
      <EmptyState
        line="Authorize alerts once in the Alerts Center — this widget then follows along."
        cta="Set up alerts"
      />
    );
  }
  if (fired === null) {
    return (
      <div className="space-y-2 p-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="skeleton h-7 rounded" />
        ))}
      </div>
    );
  }

  const unread = fired.filter((f) => !f.read).length;

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border px-2.5 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
        <span>
          <span className="num text-foreground">{ruleCount ?? "—"}</span> active
        </span>
        <span aria-hidden className="text-border">|</span>
        <span>
          <span className={`num ${unread > 0 ? "text-primary" : "text-foreground"}`}>{unread}</span>{" "}
          unread
        </span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-1.5 py-1">
        {fired.length === 0 ? (
          <div className="flex flex-1 items-center justify-center px-3 text-center font-mono text-[11px] uppercase tracking-widest text-muted-foreground">
            Nothing fired yet — your rules are watching
          </div>
        ) : (
          fired.map((f) => {
            const name = alertTargetName(f.label, f.target);
            const cta = f.cta[0] ?? null;
            return (
              <div
                key={f.id}
                className="flex shrink-0 items-center gap-2 border-b border-border/50 px-1 py-[5px] font-mono text-[11px] last:border-0"
              >
                {cta ? (
                  <Link
                    href={cta.href}
                    className={`rgl-no-drag min-w-0 shrink-0 truncate rounded transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                      f.read ? "text-muted-foreground" : "font-semibold text-foreground"
                    }`}
                  >
                    {name}
                  </Link>
                ) : (
                  <span
                    className={`min-w-0 shrink-0 truncate ${
                      f.read ? "text-muted-foreground" : "font-semibold text-foreground"
                    }`}
                  >
                    {name}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {f.summary ?? f.condition.replace(/_/g, " ").toLowerCase()}
                </span>
                <span className="shrink-0 text-muted-foreground">
                  {formatTimeAgo(f.firedAt, { minUnit: "m", nowLabel: "now", invalid: "" })}
                </span>
              </div>
            );
          })
        )}
      </div>

      <div className="flex h-7 shrink-0 items-stretch border-t border-border">
        <Link
          href="/notifications"
          className="rgl-no-drag flex flex-1 items-center justify-between px-2.5 text-[11px] font-medium text-muted-foreground transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 hover:text-foreground"
        >
          <span>Open Alerts Center</span>
          <span aria-hidden>→</span>
        </Link>
      </div>
    </div>
  );
}

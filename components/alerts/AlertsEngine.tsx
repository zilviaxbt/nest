"use client";

/**
 * AlertsEngine — the client-side alert evaluation loop (docs/AURORA.md →
 * "New features" P1 Alerts Center; Wave 3). Renders nothing.
 *
 * It rides the SHARED pools cache: usePoolsData's notify re-renders the
 * inner core whenever a fresh payload lands (SSR seed or the one shared
 * 30s refresh poller) and the effect re-evaluates every live alert against
 * it — NO poller, timer, or fetch of its own. With nothing evaluable the
 * core is unmounted entirely, so a user with no alerts pays zero extra
 * subscriptions.
 *
 * A fire is one-shot: markAlertFired stamps the record (idempotent) and the
 * toast announces it; the fired record moves to the Alerts Center inbox and
 * the header bell's mono count picks it up via the same store.
 */

import { useEffect, useRef, useSyncExternalStore } from "react";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import {
  getAlertsSnapshot,
  getServerAlertsSnapshot,
  markAlertFired,
  subscribeAlerts,
} from "@/lib/alerts/store";
import {
  alertValueText,
  describeAlertCondition,
  evaluateAlerts,
} from "@/lib/alerts/evaluate";
import { toast } from "@/components/ui/Toaster";

function useAlerts() {
  return useSyncExternalStore(subscribeAlerts, getAlertsSnapshot, getServerAlertsSnapshot);
}

function EngineCore() {
  const { pools } = usePoolsData(100);
  const alerts = useAlerts();
  // The price-cross detector's memory (alert id → last observed price),
  // owned here so it survives payloads but dies with the session.
  const lastSeenRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    if (pools.length === 0) return;

    // Drop detector memory for alerts that no longer exist.
    const alive = new Set(alerts.map((a) => a.id));
    for (const id of lastSeenRef.current.keys()) {
      if (!alive.has(id)) lastSeenRef.current.delete(id);
    }

    const fires = evaluateAlerts(alerts, pools, lastSeenRef.current);
    for (const fire of fires) {
      markAlertFired(fire.alert.id, fire.value);
      toast({
        kind: "info",
        label: "Alert fired",
        message: `${fire.alert.baseSymbol} / ${fire.alert.quoteSymbol} — ${describeAlertCondition(fire.alert)}`,
        value: `now ${alertValueText(fire.alert, fire.value)}`,
      });
    }
  }, [pools, alerts]);

  return null;
}

export function AlertsEngine() {
  const alerts = useAlerts();
  const evaluable = alerts.some((a) => a.firedAt == null && !a.muted);
  return evaluable ? <EngineCore /> : null;
}

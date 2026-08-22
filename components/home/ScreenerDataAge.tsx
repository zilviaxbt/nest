"use client";

import { useEffect, useState } from "react";
import { getPoolsLastUpdated } from "@/lib/hooks/usePoolsData";

/**
 * Page-header data-age tick for the screener (docs/AURORA.md → trust
 * chrome): a mono readout of the pools feed's age. Nothing pulses — the
 * counting tick IS the liveness proof. Past the freshness budget the tick
 * reads "stale" in destructive text, with no animation.
 */

// Pools cache TTL is 30s (lib/hooks/usePoolsData); 1.5× is the budget —
// one missed refresh reads as stale.
const FRESHNESS_BUDGET_MS = 45_000;

const EM_DASH = "—";

export function ScreenerDataAge() {
  const [ageSec, setAgeSec] = useState<number | null>(null);

  useEffect(() => {
    const tick = () => {
      const ts = getPoolsLastUpdated();
      setAgeSec(ts == null ? null : Math.max(0, Math.round((Date.now() - ts) / 1000)));
    };
    tick();
    const id = setInterval(() => {
      // Backgrounded tabs skip the churn; the next visible tick corrects.
      if (document.visibilityState === "hidden") return;
      tick();
    }, 1_000);
    return () => clearInterval(id);
  }, []);

  const stale = ageSec != null && ageSec * 1000 > FRESHNESS_BUDGET_MS;

  return (
    <span
      aria-label="Market data age"
      title="Age of the pools feed"
      className={`num text-[10px] ${stale ? "text-destructive" : "text-muted-foreground"}`}
    >
      {ageSec == null ? EM_DASH : stale ? "stale" : `${ageSec}s`}
    </span>
  );
}

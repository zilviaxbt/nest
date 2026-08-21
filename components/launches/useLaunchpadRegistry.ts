"use client";

import { useEffect, useState } from "react";
import { parseLaunchpadStatus, type LaunchpadInfo } from "./launchpad-registry";

/**
 * One-shot fetch of the launchpad registry (GET /api/launchpad-status,
 * server-cached for 5 minutes). Errors and unrecognized payloads resolve to
 * an empty list so every consumer degrades to today's single-pad rendering.
 */
export function useLaunchpadRegistry(): { pads: LaunchpadInfo[]; loading: boolean } {
  const [pads, setPads] = useState<LaunchpadInfo[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/launchpad-status")
      .then((r) => (r.ok ? r.json() : null))
      .then((data: unknown) => {
        if (!cancelled) setPads(parseLaunchpadStatus(data));
      })
      .catch(() => {
        if (!cancelled) setPads([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return { pads, loading };
}

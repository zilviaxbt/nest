"use client";

import { useEffect, useState } from "react";
import { fetchSwapConfig } from "../client";
import type { NestSwapConfig } from "../types";

/** Loads public swap configuration + feature flags from the server. */
export function useSwapConfig(): { config: NestSwapConfig | null; loading: boolean; error: string | null } {
  const [config, setConfig] = useState<NestSwapConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    fetchSwapConfig(controller.signal)
      .then((c) => {
        setConfig(c);
        setError(null);
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        setError(e instanceof Error ? e.message : "Failed to load swap config");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  return { config, loading, error };
}

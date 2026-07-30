"use client";

import { useEffect, useState } from "react";
import { encodePoolNameForUrl } from "@/lib/utils";
import type { Pool } from "@/lib/types";

export interface ResolvedToken {
  asset_id: string;
  asset_address?: string | null;
  asset_type?: string | null;
  asset_collection?: string | null;
  asset_image?: string | null;
  supply?: string | null;
}

interface TokenApiResponse {
  token: ResolvedToken;
  pools: Pool[];
}

export interface ResolvedPool {
  token: ResolvedToken;
  pool: Pool;
  poolAddress: string;
}

function poolTvl(pool: Pool): number {
  const n = typeof pool.tvl_usd === "string" ? parseFloat(pool.tvl_usd) : pool.tvl_usd;
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

/**
 * Resolve a token's highest-TVL pool for chart rendering. Given an asset id it
 * fetches `/api/token/:id` and picks the primary pool, mirroring the logic the
 * token pages use so chart parity is preserved. A falsy `assetId` resolves to
 * an idle (empty) state.
 */
export function useResolvedPool(assetId: string | null | undefined): {
  resolved: ResolvedPool | null;
  loading: boolean;
  error: string | null;
} {
  const [resolved, setResolved] = useState<ResolvedPool | null>(null);
  const [loading, setLoading] = useState(Boolean(assetId));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!assetId) {
      setResolved(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/token/${encodeURIComponent(assetId)}`)
      .then((r) =>
        r.ok ? (r.json() as Promise<TokenApiResponse>) : Promise.reject(new Error("not_found"))
      )
      .then((data) => {
        if (cancelled) return;
        const primary = [...(data.pools ?? [])].sort((a, b) => poolTvl(b) - poolTvl(a))[0];
        if (!primary) {
          setResolved(null);
          setError("No chart is available for this token yet.");
          return;
        }
        setResolved({
          token: data.token,
          pool: primary,
          poolAddress: encodePoolNameForUrl(primary.pool_name),
        });
      })
      .catch(() => {
        if (cancelled) return;
        setResolved(null);
        setError("Couldn't load this token.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [assetId]);

  return { resolved, loading, error };
}

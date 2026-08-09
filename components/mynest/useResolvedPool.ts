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

/* ── Shared resolution cache ──────────────────────────────────────────────
 * Multichart mounts up to 16 tiles at once and the tile-count slider remounts
 * them as it is dragged, so this used to fire one uncached /api/token/:id per
 * tile per remount — with no in-flight dedupe, no TTL, and a TERMINAL error
 * state. A single rate-limited response left a tile reading "Couldn't load
 * this token." until the page was reloaded.
 *
 * Same contract the app already implements in lib/token-image-cache.ts,
 * lib/profile/profile-cache.ts and lib/price-change-cache.ts: key on the
 * lowercased id, share one in-flight promise, and — the important part —
 * NEVER cache a failure, so the next mount retries instead of inheriting it.
 */
const TTL_MS = 60_000;

type Entry = { at: number; value: ResolvedPool | null };

const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<ResolvedPool | null>>();

/** Resolves to the primary pool, or null when the token has no pool yet. */
async function resolve(assetId: string): Promise<ResolvedPool | null> {
  const key = assetId.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const existing = inflight.get(key);
  if (existing) return existing;

  const p = (async () => {
    try {
      const r = await fetch(`/api/token/${encodeURIComponent(assetId)}`);
      // A non-ok response is not an answer about this token — let it throw so
      // the caller shows a retryable error and nothing is written to cache.
      if (!r.ok) throw new Error(`token ${r.status}`);
      const data = (await r.json()) as TokenApiResponse;
      const primary = [...(data.pools ?? [])].sort((a, b) => poolTvl(b) - poolTvl(a))[0];
      // "No pool for this token" IS a real answer and is worth caching.
      const value: ResolvedPool | null = primary
        ? {
            token: data.token,
            pool: primary,
            poolAddress: encodePoolNameForUrl(primary.pool_name),
          }
        : null;
      cache.set(key, { at: Date.now(), value });
      return value;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, p);
  return p;
}

/**
 * Resolve a token's highest-TVL pool for chart rendering. Given an asset id it
 * fetches `/api/token/:id` and picks the primary pool, mirroring the logic the
 * token pages use so chart parity is preserved. A falsy `assetId` resolves to
 * an idle (empty) state. Results are shared across every mounted tile.
 */
export function useResolvedPool(assetId: string | null | undefined): {
  resolved: ResolvedPool | null;
  loading: boolean;
  error: string | null;
} {
  const [resolved, setResolved] = useState<ResolvedPool | null>(() => {
    if (!assetId) return null;
    const hit = cache.get(assetId.toLowerCase());
    return hit && Date.now() - hit.at < TTL_MS ? hit.value : null;
  });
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
    resolve(assetId)
      .then((value) => {
        if (cancelled) return;
        setResolved(value);
        setError(value ? null : "No chart is available for this token yet.");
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

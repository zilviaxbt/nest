"use client";

import { useEffect, useState, useMemo } from "react";
import { useTokenImages } from "@/lib/token-image-cache";

export type TokenChangeEntry = {
  assetId: string;
  symbol: string;
  img: string | null;
  change24h: number;
  priceUsd: number | null;
  marketCap: number | null;
  /** Pool to link to (backend pool address, resolvable by /pair/[pairAddress]). */
  poolAddress: string;
};

/** Shape returned by /api/movers (see app/api/movers/route.ts). */
type MoverEntry = {
  assetId: string;
  symbol: string;
  img: string | null;
  change24h: number;
  priceUsd: number | null;
  marketCap: number | null;
  poolAddress: string;
};

type MoversResponse = { gainers?: MoverEntry[]; losers?: MoverEntry[] };

type UseTokenChangesOptions = {
  /** Proxied to `/api/movers?limit=` — home strip uses a small value; full page keeps 200. */
  limit?: number;
  /** Only enrich logos for this many top gainers + losers (each). Default: all missing. */
  imageEnrichLimit?: number;
};

/**
 * Hook returning 24h token movers sorted by price change (descending).
 *
 * Data comes from the Nest backend's server-computed `/gainers` + `/losers`
 * rankings (proxied via `/api/movers`) — indexed truth over the full pair set,
 * rather than the previous client-side sort over a capped `/api/pools` list.
 * Logos/prices missing from the backend DTO are enriched from the shared
 * token-image cache so display parity with the rest of the app is preserved.
 */
export function useTokenChanges(options: UseTokenChangesOptions = {}) {
  const { limit = 200, imageEnrichLimit } = options;
  const [raw, setRaw] = useState<MoverEntry[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/movers?limit=${limit}`)
      .then((r) => (r.ok ? r.json() : { gainers: [], losers: [] }))
      .then((data: MoversResponse) => {
        if (cancelled) return;
        const merged = [...(data.gainers ?? []), ...(data.losers ?? [])];
        // Dedupe by token (a token shouldn't be both a gainer and loser, but
        // guard anyway — keep the first, i.e. the gainer).
        const seen = new Set<string>();
        const out: MoverEntry[] = [];
        for (const e of merged) {
          if (!e.assetId || seen.has(e.assetId)) continue;
          seen.add(e.assetId);
          out.push(e);
        }
        setRaw(out);
      })
      .catch(() => {
        if (!cancelled) setRaw([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [limit]);

  const missingImageIds = useMemo(() => {
    const gainers = raw.filter((t) => t.change24h > 0).sort((a, b) => b.change24h - a.change24h);
    const losers = raw.filter((t) => t.change24h < 0).sort((a, b) => a.change24h - b.change24h);
    const gSlice =
      imageEnrichLimit != null ? gainers.slice(0, imageEnrichLimit) : gainers;
    const lSlice =
      imageEnrichLimit != null ? losers.slice(0, imageEnrichLimit) : losers;
    const ids: string[] = [];
    for (const e of [...gSlice, ...lSlice]) {
      if (!e.img && e.assetId) ids.push(e.assetId);
    }
    return ids;
  }, [raw, imageEnrichLimit]);

  const tokenInfo = useTokenImages(missingImageIds);

  const allTokens: TokenChangeEntry[] = useMemo(() => {
    return raw
      .map((e) => ({
        assetId: e.assetId,
        symbol: e.symbol,
        img: e.img ?? tokenInfo[e.assetId]?.image ?? null,
        change24h: e.change24h,
        priceUsd: e.priceUsd ?? tokenInfo[e.assetId]?.price_usd ?? null,
        marketCap: e.marketCap,
        poolAddress: e.poolAddress,
      }))
      .sort((a, b) => b.change24h - a.change24h);
  }, [raw, tokenInfo]);

  return { allTokens, loading };
}

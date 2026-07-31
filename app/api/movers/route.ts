import { NextRequest } from "next/server";
import { z } from "zod";
import { env } from "@/lib/env";
import { apiError } from "@/lib/api-error";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { fetchUpstream } from "@/lib/http/fetch-upstream";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional().default(200),
});

/** Always fetch this many from Nest; slice per request so home (12) and full page (200) share one cache. */
const UPSTREAM_LIMIT = 200;
const CACHE_TTL_MS = 30_000;

/** Minimal slice of the backend `PairDTO` we need for movers. */
type NestPairDTO = {
  address: string;
  base?: { address?: string; symbol?: string; logoUrl?: string | null };
  priceUsd?: number | null;
  marketCapUsd?: number | null;
  priceChange24h?: number | null; // ratio (0.05 = +5%), matches nest-indexer mapPair
};

/** Compact "mover" row consumed by the gainers/losers UI (mirrors TokenChangeEntry). */
export type MoverEntry = {
  assetId: string;
  symbol: string;
  img: string | null;
  change24h: number; // percent
  priceUsd: number | null;
  marketCap: number | null;
  poolAddress: string;
};

type MoversPayload = { gainers: MoverEntry[]; losers: MoverEntry[] };

function mapPairs(rows: NestPairDTO[]): MoverEntry[] {
  return rows
    .filter((p) => p.priceChange24h != null && p.base?.address)
    .map((p) => ({
      assetId: p.base!.address as string,
      symbol: p.base!.symbol || (p.base!.address as string).slice(0, 6),
      img: p.base!.logoUrl ?? null,
      // Backend returns a ratio; the app renders price change as ratio × 100
      // everywhere (see blockchain/adapters/nest-indexer.ts mapPair). Match it.
      change24h: (p.priceChange24h as number) * 100,
      priceUsd: p.priceUsd ?? null,
      marketCap: p.marketCapUsd ?? null,
      poolAddress: p.address,
    }));
}

async function fetchMoversSplit(limit: number): Promise<MoversPayload> {
  // no-store: the route's getOrSet is the single server cache; a Next fetch
  // cache underneath it only stacked a second 30s TTL on the same data.
  const [gRes, lRes] = await Promise.all([
    fetchUpstream(`${env.NEST_API_URL}/gainers?limit=${limit}`, {
      headers: { Accept: "application/json", ...nestApiHeaders() },
      timeoutMs: 15_000,
      cache: "no-store",
    }),
    fetchUpstream(`${env.NEST_API_URL}/losers?limit=${limit}`, {
      headers: { Accept: "application/json", ...nestApiHeaders() },
      timeoutMs: 15_000,
      cache: "no-store",
    }),
  ]);
  const gainers = gRes.ok ? mapPairs((await gRes.json()) as NestPairDTO[]) : [];
  const losers = lRes.ok ? mapPairs((await lRes.json()) as NestPairDTO[]) : [];
  if (!gRes.ok) console.warn(`[movers] Nest ${gRes.status} for gainers`);
  if (!lRes.ok) console.warn(`[movers] Nest ${lRes.status} for losers`);
  return { gainers, losers };
}

/** Prefer Nest `/movers` (one pairs scan); fall back to gainers∥losers. */
async function fetchMoversUpstream(): Promise<MoversPayload> {
  const res = await fetchUpstream(
    `${env.NEST_API_URL}/movers?limit=${UPSTREAM_LIMIT}`,
    {
      headers: { Accept: "application/json", ...nestApiHeaders() },
      timeoutMs: 15_000,
      // no-store: see fetchMoversSplit — getOrSet is the single cache layer.
      cache: "no-store",
    },
  );
  if (res.ok) {
    const data = (await res.json()) as {
      gainers?: NestPairDTO[];
      losers?: NestPairDTO[];
    };
    return {
      gainers: Array.isArray(data.gainers) ? mapPairs(data.gainers) : [],
      losers: Array.isArray(data.losers) ? mapPairs(data.losers) : [],
    };
  }
  if (res.status !== 404) {
    console.warn(`[movers] Nest ${res.status} for /movers — falling back to split`);
  }
  return fetchMoversSplit(UPSTREAM_LIMIT);
}

/**
 * Top 24h gainers and losers, sourced from the Nest backend's server-computed,
 * indexed price-change rankings. Cached in-process (+ Redis L2 when configured)
 * so home strip and /gainers-losers share a warm payload.
 */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "movers", 60);
    if (limited) return limited;

    const parsed = querySchema.safeParse({
      limit: request.nextUrl.searchParams.get("limit") ?? undefined,
    });
    const limit = parsed.success ? parsed.data.limit : 200;

    const payload = await getOrSet(
      `movers:v1:${UPSTREAM_LIMIT}`,
      () => fetchMoversUpstream(),
      CACHE_TTL_MS,
    );

    return Response.json(
      {
        gainers: payload.gainers.slice(0, limit),
        losers: payload.losers.slice(0, limit),
      },
      { headers: publicCache(30, 60) },
    );
  } catch (e) {
    console.error("GET /api/movers", e);
    return apiError(e);
  }
}

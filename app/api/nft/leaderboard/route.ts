import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";
import {
  buildLeaderboardQuery,
  DEFAULT_NFT_SORT,
  DEFAULT_NFT_WINDOW,
  NFT_SORT_KEYS,
  NFT_WINDOWS,
  parseCoverage,
  parseLeaderboardPayload,
  type NftCollectionRow,
} from "@/lib/nft/leaderboard";

/**
 * BFF for the /nft leaderboard (NFT Stage A). Dedicated route rather than a
 * new root on the explorer proxy: the payload gets a defensive zod pass here
 * (parseLeaderboardPayload drops malformed rows instead of shipping them to
 * the client), and the 20s shared cache absorbs every visitor's tab-flipping
 * into at most three upstream reads a minute per view.
 *
 * Upstream: GET ${NEST_API_URL}/explorer/nft/collections — the backend half
 * of Stage A, built in parallel; every row field is optional on the wire.
 */

const querySchema = z.object({
  window: z.enum(NFT_WINDOWS).default(DEFAULT_NFT_WINDOW),
  sort: z.enum(NFT_SORT_KEYS).default(DEFAULT_NFT_SORT),
  dir: z.enum(["asc", "desc"]).default("desc"),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
  all: z.enum(["0", "1"]).default("0"),
});

async function fetchLeaderboardRows(
  query: string,
): Promise<{ rows: NftCollectionRow[]; coverage: ReturnType<typeof parseCoverage> }> {
  const res = await fetch(`${env.NEST_API_URL}/explorer/nft/collections?${query}`, {
    signal: AbortSignal.timeout(15_000),
    headers: { accept: "application/json", ...nestApiHeaders() },
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`NFT collections upstream responded ${res.status}`);
  }
  const json = await res.json();
  return { rows: parseLeaderboardPayload(json), coverage: parseCoverage(json) };
}

export async function GET(request: NextRequest) {
  try {
    // One fetch per window/sort/toggle interaction; even busy tabs stay far
    // below this, and the shared cache keeps hot views off the backend anyway.
    const limited = await enforceRateLimit(request, "nft-leaderboard", 120);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      window: searchParams.get("window") ?? undefined,
      sort: searchParams.get("sort") ?? undefined,
      dir: searchParams.get("dir") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
      offset: searchParams.get("offset") ?? undefined,
      all: searchParams.get("all") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }
    const { window, sort, dir, limit, offset, all } = parsed.data;
    const upstreamQuery = buildLeaderboardQuery({
      window,
      sort,
      dir,
      limit,
      offset,
      all: all === "1",
    });

    // Empty results ride getOrSet's built-in short TTL for empty arrays, so a
    // backend that is still backfilling recovers quickly.
    const payload = await getOrSet(
      `nft:leaderboard:${upstreamQuery}`,
      () => fetchLeaderboardRows(upstreamQuery),
      20_000,
    );

    const { publicCache } = await import("@/lib/http/cache-headers");
    return Response.json(
      { rows: payload.rows, coverage: payload.coverage },
      { headers: publicCache(20, 40) },
    );
  } catch (e) {
    console.error("GET /api/nft/leaderboard", e);
    return apiError(e);
  }
}

import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";
import { publicCache } from "@/lib/http/cache-headers";
import { parseCollectionDetail } from "@/lib/nft/collection";

/**
 * BFF for one NFT collection's market detail (Stage B) — same contract as the
 * leaderboard route: defensive parse here so malformed upstream payloads
 * become an error the page can render honestly, never a half-shaped object in
 * the client; 20s shared cache absorbs tab-flipping.
 */

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  const { address } = await params;
  if (!ADDR_RE.test(address)) return apiError("invalid collection address", 400);
  const limited = await enforceRateLimit(request, "nft-collection", 60);
  if (limited) return limited;

  const a = address.toLowerCase();
  try {
    const detail = await getOrSet(
      `nft:collection:${a}`,
      async () => {
        const res = await fetch(`${env.NEST_API_URL}/explorer/nft/collections/${a}`, {
          headers: nestApiHeaders(),
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 404) return { notFound: true as const };
        if (!res.ok) throw new Error(`upstream ${res.status}`);
        return { payload: (await res.json()) as unknown };
      },
      20_000,
    );

    if ("notFound" in detail) return apiError("collection not found", 404);
    const parsed = parseCollectionDetail(detail.payload);
    if (!parsed) return apiError("malformed upstream payload", 502);
    return Response.json(parsed, { headers: publicCache(20, 40) });
  } catch (e) {
    console.error("GET /api/nft/collection", e);
    return apiError("collection detail unavailable", 502);
  }
}

import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";
import { publicCache } from "@/lib/http/cache-headers";

/**
 * BFF for a collection's token gallery — id-ordered tokens with images and
 * latest sale price, offset-paged with the total. Pages are near-static (a
 * token's image rarely changes), so they cache for minutes; the offset is
 * clamped and the limit capped so the cache key space stays bounded.
 */

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  const { address } = await params;
  if (!ADDR_RE.test(address)) return apiError("invalid collection address", 400);
  const limited = await enforceRateLimit(request, "nft-tokens", 120);
  if (limited) return limited;

  const url = new URL(request.url);
  const limitRaw = Number(url.searchParams.get("limit") ?? 30);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(120, Math.floor(limitRaw))) : 30;
  const offsetRaw = Number(url.searchParams.get("offset") ?? 0);
  const offset = Number.isFinite(offsetRaw)
    ? Math.max(0, Math.min(100_000, Math.floor(offsetRaw)))
    : 0;

  const a = address.toLowerCase();
  try {
    const page = await getOrSet(
      `nft:tokens:${a}:${limit}:${offset}`,
      async () => {
        const res = await fetch(
          `${env.NEST_API_URL}/explorer/nft/collections/${a}/tokens?limit=${limit}&offset=${offset}`,
          { headers: nestApiHeaders(), signal: AbortSignal.timeout(15_000) },
        );
        if (!res.ok) throw new Error(`upstream ${res.status}`);
        return (await res.json()) as unknown;
      },
      120_000,
    );
    return Response.json(page, { headers: publicCache(120, 300) });
  } catch (e) {
    console.error("GET /api/nft/collection/tokens", e);
    return apiError("token gallery unavailable", 502);
  }
}

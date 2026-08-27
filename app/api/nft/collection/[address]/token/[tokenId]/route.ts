import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";
import { publicCache } from "@/lib/http/cache-headers";

/**
 * BFF for one token's popup detail — image, owner, full sale history. A short
 * shared cache: the popup is opened in bursts (browsing a gallery) and a
 * token's history moves at sale speed, not poll speed.
 */

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;
const TOKEN_ID_RE = /^[0-9]{1,78}$/;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string; tokenId: string }> },
) {
  const { address, tokenId } = await params;
  if (!ADDR_RE.test(address)) return apiError("invalid collection address", 400);
  if (!TOKEN_ID_RE.test(tokenId)) return apiError("invalid token id", 400);
  const limited = await enforceRateLimit(request, "nft-token-detail", 120);
  if (limited) return limited;

  const a = address.toLowerCase();
  try {
    const detail = await getOrSet(
      `nft:token:${a}:${tokenId}`,
      async () => {
        const res = await fetch(
          `${env.NEST_API_URL}/explorer/nft/collections/${a}/tokens/${tokenId}`,
          { headers: nestApiHeaders(), signal: AbortSignal.timeout(15_000) },
        );
        if (res.status === 404) return { notFound: true } as const;
        if (!res.ok) throw new Error(`upstream ${res.status}`);
        return (await res.json()) as unknown;
      },
      30_000,
    );
    if ((detail as { notFound?: boolean }).notFound) return apiError("token not found", 404);
    return Response.json(detail, { headers: publicCache(30, 60) });
  } catch (e) {
    console.error("GET /api/nft/collection/token", e);
    return apiError("token detail unavailable", 502);
  }
}

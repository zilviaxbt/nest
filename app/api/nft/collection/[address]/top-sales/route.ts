import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";
import { publicCache } from "@/lib/http/cache-headers";

/**
 * BFF for a collection's hero ranking — tokens by their highest sale ever,
 * images attached. Deliberately labeled TOP SALES, not rarity: trait metadata
 * is not ingested yet, so sale price is the only per-token distinction the
 * index can honestly rank by (owner informed 2026-08-26).
 */

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  const { address } = await params;
  if (!ADDR_RE.test(address)) return apiError("invalid collection address", 400);
  const limited = await enforceRateLimit(request, "nft-top-sales", 120);
  if (limited) return limited;

  const url = new URL(request.url);
  const limitRaw = Number(url.searchParams.get("limit") ?? 15);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(30, Math.floor(limitRaw))) : 15;

  const a = address.toLowerCase();
  try {
    const page = await getOrSet(
      `nft:top-sales:${a}:${limit}`,
      async () => {
        const res = await fetch(
          `${env.NEST_API_URL}/explorer/nft/collections/${a}/top-sales?limit=${limit}`,
          { headers: nestApiHeaders(), signal: AbortSignal.timeout(15_000) },
        );
        if (!res.ok) throw new Error(`upstream ${res.status}`);
        return (await res.json()) as unknown;
      },
      60_000,
    );
    return Response.json(page, { headers: publicCache(60, 120) });
  } catch (e) {
    console.error("GET /api/nft/collection/top-sales", e);
    return apiError("top sales unavailable", 502);
  }
}

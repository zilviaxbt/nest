import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";
import { publicCache } from "@/lib/http/cache-headers";

/**
 * BFF for the /nft page's live feed — the newest sales across every
 * collection. Short shared cache: every poller within the window rides one
 * upstream read, the Live Feed pattern.
 */
export async function GET(request: NextRequest) {
  const limited = await enforceRateLimit(request, "nft-recent-sales", 120);
  if (limited) return limited;

  const url = new URL(request.url);
  const limitRaw = Number(url.searchParams.get("limit") ?? 10);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(50, Math.floor(limitRaw))) : 10;

  try {
    const page = await getOrSet(
      `nft:recent-sales:${limit}`,
      async () => {
        const res = await fetch(`${env.NEST_API_URL}/explorer/nft/sales/recent?limit=${limit}`, {
          headers: nestApiHeaders(),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`upstream ${res.status}`);
        return (await res.json()) as unknown;
      },
      8_000,
    );
    return Response.json(page, { headers: publicCache(8, 20) });
  } catch (e) {
    console.error("GET /api/nft/recent-sales", e);
    return apiError("recent sales unavailable", 502);
  }
}

import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { fetchUpstream } from "@/lib/http/fetch-upstream";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { decodePoolNameFromUrl } from "@/lib/utils";

/**
 * Multi-window (5m/1h/6h/24h) DexScreener-style pair stats. Direct proxy to the
 * Nest backend `GET /pairs/:address/stats`; the DB stays owned by the backend.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ poolName: string }> },
) {
  try {
    const limited = await enforceRateLimit(request, "pair-stats", 240);
    if (limited) return limited;

    const { poolName } = await context.params;
    const decoded = decodePoolNameFromUrl(poolName);
    const base = env.NEST_API_URL.replace(/\/$/, "");
    const res = await fetchUpstream(`${base}/pairs/${encodeURIComponent(decoded)}/stats`, {
      headers: nestApiHeaders(),
      cache: "no-store",
      timeoutMs: 15_000,
    });
    if (!res.ok) {
      return Response.json({ error: "Stats not available" }, { status: res.status });
    }
    return Response.json(await res.json(), { headers: publicCache(15, 30) });
  } catch (e) {
    console.error("GET /api/pair/[poolName]/stats", e);
    return apiError(e);
  }
}

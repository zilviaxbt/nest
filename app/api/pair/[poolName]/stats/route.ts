import { NextRequest } from "next/server";
import { UpstreamNotOk } from "@/app/api/pair/_lib/upstream";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { fetchUpstream } from "@/lib/http/fetch-upstream";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";
import { decodePoolNameFromUrl } from "@/lib/utils";

/**
 * Multi-window (5m/1h/6h/24h) DexScreener-style pair stats. Proxy to the Nest
 * backend `GET /pairs/:address/stats`; the DB stays owned by the backend.
 * Server-cached at the same 15s the Cache-Control header declares — no CDN
 * fronts this deployment, so without getOrSet every viewer's 15s poll was its
 * own backend Postgres read; single-flight collapses concurrent viewers of a
 * hot pair to one upstream fetch per TTL.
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
    const stats = await getOrSet(
      `pair-stats:${decoded}`,
      async () => {
        const res = await fetchUpstream(`${base}/pairs/${encodeURIComponent(decoded)}/stats`, {
          headers: nestApiHeaders(),
          cache: "no-store",
          timeoutMs: 15_000,
        });
        if (!res.ok) throw new UpstreamNotOk(res.status);
        return res.json();
      },
      15_000,
    );
    return Response.json(stats, { headers: publicCache(15, 30) });
  } catch (e) {
    if (e instanceof UpstreamNotOk) {
      return Response.json({ error: "Stats not available" }, { status: e.status });
    }
    console.error("GET /api/pair/[poolName]/stats", e);
    return apiError(e);
  }
}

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
 * Buys/sells/volume activity for one pair. Server-cached per (pair, window) at
 * the same 10s the Cache-Control header declares — no CDN fronts this
 * deployment, so without getOrSet every viewer's 15s poll was its own backend
 * Postgres read; single-flight collapses concurrent viewers to one fetch.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ poolName: string }> },
) {
  try {
    const limited = await enforceRateLimit(request, "pair-activity", 240);
    if (limited) return limited;

    const { poolName } = await context.params;
    const decoded = decodePoolNameFromUrl(poolName);
    const windowSec = Math.min(
      86400,
      Math.max(300, parseInt(request.nextUrl.searchParams.get("windowSec") ?? "86400", 10) || 86400),
    );
    const base = env.NEST_API_URL.replace(/\/$/, "");
    const activity = await getOrSet(
      `pair-activity:${decoded}:${windowSec}`,
      async () => {
        const res = await fetchUpstream(
          `${base}/pairs/${encodeURIComponent(decoded)}/activity?windowSec=${windowSec}`,
          { headers: nestApiHeaders(), cache: "no-store", timeoutMs: 15_000 },
        );
        if (!res.ok) throw new UpstreamNotOk(res.status);
        return res.json();
      },
      10_000,
    );
    return Response.json(activity, { headers: publicCache(10, 20) });
  } catch (e) {
    if (e instanceof UpstreamNotOk) {
      return Response.json({ error: "Activity not available" }, { status: e.status });
    }
    console.error("GET /api/pair/[poolName]/activity", e);
    return apiError(e);
  }
}

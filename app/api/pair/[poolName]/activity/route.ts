import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { fetchUpstream } from "@/lib/http/fetch-upstream";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { decodePoolNameFromUrl } from "@/lib/utils";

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
    const res = await fetchUpstream(
      `${base}/pairs/${encodeURIComponent(decoded)}/activity?windowSec=${windowSec}`,
      { headers: nestApiHeaders(), cache: "no-store", timeoutMs: 15_000 },
    );
    if (!res.ok) {
      return Response.json({ error: "Activity not available" }, { status: res.status });
    }
    return Response.json(await res.json(), { headers: publicCache(10, 20) });
  } catch (e) {
    console.error("GET /api/pair/[poolName]/activity", e);
    return apiError(e);
  }
}

import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";

/**
 * BFF for the verified Top Traders board. The backend serves a small
 * pre-refreshed table (never a live scan), so this is a thin cached relay —
 * 30s shared cache keeps a busy page to ~2 upstream reads a minute.
 */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "traders-board", 60);
    if (limited) return limited;

    const limitRaw = Number.parseInt(request.nextUrl.searchParams.get("limit") ?? "50", 10);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, limitRaw)) : 50;
    // Suspected market makers / MEV bots are excluded unless explicitly asked
    // for. Part of the cache key — the two boards are different rows.
    const includeAutomated = request.nextUrl.searchParams.get("includeAutomated") === "1";

    const payload = await getOrSet(`traders:board:${limit}:${includeAutomated ? "all" : "human"}`, async () => {
      const upstream = `${env.NEST_API_URL}/traders/leaderboard?limit=${limit}${includeAutomated ? "&includeAutomated=1" : ""}`;
      const res = await fetch(upstream, {
        signal: AbortSignal.timeout(10_000),
        headers: { accept: "application/json", ...nestApiHeaders() },
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`traders leaderboard upstream ${res.status}`);
      return res.json();
    }, 30_000);

    const { publicCache } = await import("@/lib/http/cache-headers");
    return Response.json(payload, { headers: publicCache(30, 60) });
  } catch (e) {
    console.error("GET /api/traders/leaderboard", e);
    return apiError(e);
  }
}

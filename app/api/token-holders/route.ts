import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";

/**
 * BFF for batch token holder counts (fan cards' Hodl stat). Proxies the
 * explorer's count-only endpoint with a shared short cache — holder counts
 * move slowly, and every open fan asks about the same ~12 tokens.
 */

const MAX_IDS = 30;
const ADDR_RE = /^0x[a-f0-9]{40}$/;
const CACHE_TTL_MS = 120_000;

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "token-holders", 60);
    if (limited) return limited;

    const raw = request.nextUrl.searchParams.get("ids") ?? "";
    const ids = [
      ...new Set(
        raw
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter((s) => ADDR_RE.test(s)),
      ),
    ].slice(0, MAX_IDS);
    if (ids.length === 0) return Response.json({ counts: {} });

    const key = `holder-counts:${[...ids].sort().join(",")}`;
    const counts = await getOrSet(key, async () => {
      const res = await fetch(
        `${env.NEST_API_URL}/explorer/tokens/holder-counts?addresses=${ids.join(",")}`,
        {
          signal: AbortSignal.timeout(10_000),
          headers: { accept: "application/json", ...nestApiHeaders() },
          cache: "no-store",
        },
      );
      if (!res.ok) throw new Error(`holder-counts upstream ${res.status}`);
      const data = (await res.json()) as { counts?: Record<string, number> };
      return data.counts ?? {};
    }, CACHE_TTL_MS);

    const { publicCache } = await import("@/lib/http/cache-headers");
    return Response.json({ counts }, { headers: publicCache(60, 120) });
  } catch (e) {
    console.error("GET /api/token-holders", e);
    return apiError(e);
  }
}

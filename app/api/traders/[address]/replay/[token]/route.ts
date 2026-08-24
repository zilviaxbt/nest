import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";

/**
 * BFF for the trade replay: candles for the position's window plus the
 * trader's trades in chain order. The payload is immutable history almost
 * always (the position ended), so a 60s shared cache is generous.
 */
const ADDR_RE = /^0x[a-f0-9]{40}$/;

export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ address: string; token: string }> },
) {
  try {
    const limited = await enforceRateLimit(request, "trader-replay", 60);
    if (limited) return limited;

    const { address: rawA, token: rawT } = await ctx.params;
    const address = rawA?.toLowerCase() ?? "";
    const token = rawT?.toLowerCase() ?? "";
    if (!ADDR_RE.test(address) || !ADDR_RE.test(token)) {
      return Response.json({ error: "invalid address" }, { status: 400 });
    }

    const payload = await getOrSet(`traders:replay:${address}:${token}`, async () => {
      const res = await fetch(`${env.NEST_API_URL}/traders/${address}/replay/${token}`, {
        signal: AbortSignal.timeout(10_000),
        headers: { accept: "application/json", ...nestApiHeaders() },
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`trader replay upstream ${res.status}`);
      return res.json();
    }, 60_000);

    const { publicCache } = await import("@/lib/http/cache-headers");
    return Response.json(payload, { headers: publicCache(60, 120) });
  } catch (e) {
    console.error("GET /api/traders/[address]/replay/[token]", e);
    return apiError(e);
  }
}

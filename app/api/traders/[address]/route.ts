import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";

/**
 * BFF for one trader's verified drill-down: per-pair clamp-PnL breakdown
 * plus their most recent archived trades (the receipts — every row carries
 * its tx hash). One round trip per row expansion.
 */
const ADDR_RE = /^0x[a-f0-9]{40}$/;

export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ address: string }> },
) {
  try {
    const limited = await enforceRateLimit(request, "trader-detail", 60);
    if (limited) return limited;

    const { address: raw } = await ctx.params;
    const address = raw?.toLowerCase() ?? "";
    if (!ADDR_RE.test(address)) {
      return Response.json({ error: "invalid address" }, { status: 400 });
    }

    const payload = await getOrSet(`traders:detail:${address}`, async () => {
      const headers = { accept: "application/json", ...nestApiHeaders() } as const;
      const [pnlRes, tradesRes] = await Promise.all([
        fetch(`${env.NEST_API_URL}/traders/${address}/pnl?limit=25`, {
          signal: AbortSignal.timeout(10_000), headers, cache: "no-store",
        }),
        fetch(`${env.NEST_API_URL}/traders/${address}/trades?limit=20`, {
          signal: AbortSignal.timeout(10_000), headers, cache: "no-store",
        }),
      ]);
      if (!pnlRes.ok) throw new Error(`trader pnl upstream ${pnlRes.status}`);
      if (!tradesRes.ok) throw new Error(`trader trades upstream ${tradesRes.status}`);
      return { breakdown: await pnlRes.json(), trades: await tradesRes.json() };
    }, 30_000);

    const { publicCache } = await import("@/lib/http/cache-headers");
    return Response.json(payload, { headers: publicCache(30, 60) });
  } catch (e) {
    console.error("GET /api/traders/[address]", e);
    return apiError(e);
  }
}

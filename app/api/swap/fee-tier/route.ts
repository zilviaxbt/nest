import type { NextRequest } from "next/server";
import { getAddress, isAddress } from "viem";
import { getSwapServices } from "@/swap";
import { getClientIp, newCorrelationId, swapRateLimit, respondError } from "../_lib/http";

/**
 * Returns the treasury fee tier for a wallet based on its $NEST holdings.
 *
 * The fee itself is always enforced server-side at quote time; this endpoint is
 * informational so the widget can show the user their current tier and holdings
 * and refresh it periodically. No wallet address = default (standard) tier.
 */
export async function GET(req: NextRequest) {
  const correlationId = newCorrelationId();
  try {
    if (!(await swapRateLimit(`fee-tier:ip:${getClientIp(req)}`, 60, 60_000))) {
      return Response.json({ error: "Too many requests." }, { status: 429 });
    }

    const raw = req.nextUrl.searchParams.get("address") ?? "";
    const address = raw && isAddress(raw) ? getAddress(raw) : undefined;

    const tier = await getSwapServices().swapService.feeTier(address);
    return Response.json(tier, {
      headers: { "Cache-Control": "no-store", "x-correlation-id": correlationId },
    });
  } catch (e) {
    return respondError(e, correlationId);
  }
}

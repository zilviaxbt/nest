import type { NextRequest } from "next/server";
import { getAddress, isAddress } from "viem";
import { getSwapServices, SwapError } from "@/swap";
import { getClientIp, newCorrelationId, respondError, swapRateLimit } from "../../_lib/http";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ swapId: string }> }
) {
  const correlationId = newCorrelationId();
  try {
    const { swapId } = await context.params;
    // Every call refreshes provider status, so an id in the wrong hands is
    // upstream-quota amplification. The client polls one swap every 4s (15/min).
    const ip = getClientIp(req);
    if (!(await swapRateLimit(`status:ip:${ip}`, 120, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many status requests.", {
        detail: { limiter: "nest-api" },
      });
    }
    if (!(await swapRateLimit(`status:swap:${swapId}`, 30, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many status requests for this swap.", {
        detail: { limiter: "nest-api" },
      });
    }
    // Asserted owner. Public data, so a query param is fine — unlike a session
    // token, which must never reach the access log.
    const asserted = req.nextUrl.searchParams.get("walletAddress");
    if (asserted && !isAddress(asserted)) {
      throw new SwapError("VALIDATION_ERROR", "Invalid wallet address.");
    }
    const result = await getSwapServices().swapService.status(
      swapId,
      asserted ? getAddress(asserted) : undefined
    );
    return Response.json(result);
  } catch (e) {
    return respondError(e, correlationId);
  }
}

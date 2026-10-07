import type { NextRequest } from "next/server";
import { getAddress } from "viem";
import { getSwapServices, SwapError } from "@/swap";
import { isBanned } from "@/lib/moderation/store";
import {
  getClientIp,
  newCorrelationId,
  parseJsonBody,
  swapRateLimit,
  reportSwapAttempt,
  reportSwapSuccess,
  respondError,
  type SwapOpsContext,
} from "../_lib/http";
import { swapRequestContext } from "../_lib/region";
import { quoteRequestSchema } from "../_lib/schemas";

export async function POST(req: NextRequest) {
  const correlationId = newCorrelationId();
  const ctx: SwapOpsContext = { stage: "quote", route: "/api/swap/quote", startedAt: Date.now() };
  try {
    reportSwapAttempt(correlationId, ctx);
    const ip = getClientIp(req);
    if (!(await swapRateLimit(`quote:ip:${ip}`, 30, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many quote requests. Please slow down.", {
        detail: { limiter: "nest-api" },
      });
    }

    const body = await parseJsonBody(req);
    const parsed = quoteRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new SwapError("VALIDATION_ERROR", "Invalid quote request.", {
        detail: parsed.error.flatten(),
      });
    }

    const swapper = getAddress(parsed.data.swapper);
    ctx.walletAddress = swapper;
    if (isBanned(swapper)) {
      throw new SwapError("VALIDATION_ERROR", "This wallet is banned from Nest.");
    }
    if (!(await swapRateLimit(`quote:wallet:${swapper.toLowerCase()}`, 60, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many quote requests for this wallet.", {
        detail: { limiter: "nest-api" },
      });
    }

    const region = swapRequestContext(req.headers);
    const result = await getSwapServices().swapService.quote(
      {
        swapper,
        tokenInChainId: parsed.data.tokenInChainId,
        tokenOutChainId: parsed.data.tokenOutChainId,
        tokenIn: getAddress(parsed.data.tokenIn),
        tokenOut: getAddress(parsed.data.tokenOut),
        amount: parsed.data.amount,
        tradeType: "EXACT_INPUT",
        slippageBps: parsed.data.slippageBps,
      },
      correlationId,
      region
    );
    ctx.routeKind = result?.quote?.routeKind;
    reportSwapSuccess(correlationId, ctx);
    return Response.json(result, { headers: { "x-correlation-id": correlationId } });
  } catch (e) {
    return respondError(e, correlationId, ctx);
  }
}

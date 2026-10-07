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
import { executeRequestSchema } from "../_lib/schemas";

export async function POST(req: NextRequest) {
  const correlationId = newCorrelationId();
  const ctx: SwapOpsContext = { stage: "execute", route: "/api/swap/execute", startedAt: Date.now() };
  try {
    reportSwapAttempt(correlationId, ctx);
    const ip = getClientIp(req);
    if (!(await swapRateLimit(`execute:ip:${ip}`, 20, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many execution requests.", {
        detail: { limiter: "nest-api" },
      });
    }
    const parsed = executeRequestSchema.safeParse(await parseJsonBody(req));
    if (!parsed.success) {
      throw new SwapError("VALIDATION_ERROR", "Invalid execute request.", {
        detail: parsed.error.flatten(),
      });
    }
    const walletAddress = getAddress(parsed.data.walletAddress);
    ctx.walletAddress = walletAddress;
    if (isBanned(walletAddress)) {
      throw new SwapError("VALIDATION_ERROR", "This wallet is banned from Nest.");
    }
    const region = swapRequestContext(req.headers);
    const result = await getSwapServices().swapService.execute(
      {
        quoteId: parsed.data.quoteId,
        walletAddress,
        permitSignature: parsed.data.permitSignature as `0x${string}` | undefined,
      },
      correlationId,
      region
    );
    reportSwapSuccess(correlationId, ctx);
    return Response.json(result, { headers: { "x-correlation-id": correlationId } });
  } catch (e) {
    return respondError(e, correlationId, ctx);
  }
}

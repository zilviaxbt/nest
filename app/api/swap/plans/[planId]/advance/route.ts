import type { NextRequest } from "next/server";
import { getAddress, isAddress } from "viem";
import { z } from "zod";
import { getSwapServices, SwapError } from "@/swap";
import {
  getClientIp,
  newCorrelationId,
  parseJsonBody,
  swapRateLimit,
  reportSwapSuccess,
  respondError,
  type SwapOpsContext,
} from "../../../_lib/http";
import { advanceRequestSchema } from "../../../_lib/schemas";

/**
 * The shared request plus the asserted owner. Optional only because the current
 * swap client does not send it yet; when present it must match the stored record.
 */
const advanceBodySchema = advanceRequestSchema.extend({
  walletAddress: z
    .string()
    .refine((v) => isAddress(v), "invalid address")
    .optional(),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ planId: string }> }
) {
  const correlationId = newCorrelationId();
  const ctx: SwapOpsContext = {
    stage: "plan_advance",
    route: "/api/swap/plans/:planId/advance",
    startedAt: Date.now(),
  };
  try {
    const { planId } = await context.params;
    const ip = getClientIp(req);
    if (!(await swapRateLimit(`advance:ip:${ip}`, 60, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many plan advancement requests.", {
        detail: { limiter: "nest-api" },
      });
    }
    const parsed = advanceBodySchema.safeParse(await parseJsonBody(req));
    if (!parsed.success) {
      throw new SwapError("VALIDATION_ERROR", "Invalid advance request.", {
        detail: parsed.error.flatten(),
      });
    }
    // planId in the path is informational for logging; the swap record is the
    // authority for which plan is being advanced.
    void planId;
    const result = await getSwapServices().swapService.advance(
      {
        quoteId: parsed.data.quoteId,
        swapId: parsed.data.swapId,
        completedStepId: parsed.data.completedStepId,
        transactionHash: parsed.data.transactionHash as `0x${string}` | undefined,
        signature: parsed.data.signature as `0x${string}` | undefined,
      },
      parsed.data.walletAddress ? getAddress(parsed.data.walletAddress) : undefined
    );
    reportSwapSuccess(correlationId, ctx);
    return Response.json(result);
  } catch (e) {
    return respondError(e, correlationId, ctx);
  }
}

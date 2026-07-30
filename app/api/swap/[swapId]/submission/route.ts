import type { NextRequest } from "next/server";
import { getAddress, isAddress } from "viem";
import { z } from "zod";
import { getSwapServices, SwapError } from "@/swap";
import {
  getClientIp,
  newCorrelationId,
  parseJsonBody,
  respondError,
  swapRateLimit,
} from "../../_lib/http";
import { submissionRequestSchema } from "../../_lib/schemas";

/**
 * The shared report plus the asserted owner. Optional only because the current
 * swap client does not send it yet; when present it must match the stored record.
 */
const submissionBodySchema = submissionRequestSchema.extend({
  walletAddress: z
    .string()
    .refine((v) => isAddress(v), "invalid address")
    .optional(),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ swapId: string }> }
) {
  const correlationId = newCorrelationId();
  try {
    const { swapId } = await context.params;
    const ip = getClientIp(req);
    if (!(await swapRateLimit(`submission:ip:${ip}`, 30, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many submission reports.", {
        detail: { limiter: "nest-api" },
      });
    }
    const parsed = submissionBodySchema.safeParse(await parseJsonBody(req));
    if (!parsed.success) {
      throw new SwapError("VALIDATION_ERROR", "Invalid submission report.", {
        detail: parsed.error.flatten(),
      });
    }
    const result = await getSwapServices().swapService.submission(
      swapId,
      {
        actionId: parsed.data.actionId,
        chainId: parsed.data.chainId,
        transactionHash: parsed.data.transactionHash as `0x${string}`,
      },
      parsed.data.walletAddress ? getAddress(parsed.data.walletAddress) : undefined
    );
    return Response.json(result);
  } catch (e) {
    return respondError(e, correlationId);
  }
}

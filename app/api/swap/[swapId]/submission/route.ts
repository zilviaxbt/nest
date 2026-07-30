import type { NextRequest } from "next/server";
import { getSwapServices, SwapError } from "@/swap";
import { newCorrelationId, parseJsonBody, respondError } from "../../_lib/http";
import { submissionRequestSchema } from "../../_lib/schemas";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ swapId: string }> }
) {
  const correlationId = newCorrelationId();
  try {
    const { swapId } = await context.params;
    const parsed = submissionRequestSchema.safeParse(await parseJsonBody(req));
    if (!parsed.success) {
      throw new SwapError("VALIDATION_ERROR", "Invalid submission report.", {
        detail: parsed.error.flatten(),
      });
    }
    const result = await getSwapServices().swapService.submission(swapId, {
      actionId: parsed.data.actionId,
      chainId: parsed.data.chainId,
      transactionHash: parsed.data.transactionHash as `0x${string}`,
    });
    return Response.json(result);
  } catch (e) {
    return respondError(e, correlationId);
  }
}

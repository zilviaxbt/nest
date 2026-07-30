import type { NextRequest } from "next/server";
import { getAddress } from "viem";
import { getSwapServices, SwapError } from "@/swap";
import { newCorrelationId, parseJsonBody, respondError, type SwapOpsContext } from "../_lib/http";
import { approvalRequestSchema } from "../_lib/schemas";

export async function POST(req: NextRequest) {
  const correlationId = newCorrelationId();
  const ctx: SwapOpsContext = { stage: "approval", route: "/api/swap/approval", startedAt: Date.now() };
  try {
    const parsed = approvalRequestSchema.safeParse(await parseJsonBody(req));
    if (!parsed.success) {
      throw new SwapError("VALIDATION_ERROR", "Invalid approval request.", {
        detail: parsed.error.flatten(),
      });
    }
    const approval = await getSwapServices().swapService.approval(
      parsed.data.quoteId,
      getAddress(parsed.data.walletAddress)
    );
    return Response.json(approval);
  } catch (e) {
    return respondError(e, correlationId, ctx);
  }
}

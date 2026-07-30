import type { NextRequest } from "next/server";
import { getSwapServices } from "@/swap";
import { newCorrelationId, respondError } from "../../_lib/http";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ swapId: string }> }
) {
  const correlationId = newCorrelationId();
  try {
    const { swapId } = await context.params;
    const result = await getSwapServices().swapService.status(swapId);
    return Response.json(result);
  } catch (e) {
    return respondError(e, correlationId);
  }
}

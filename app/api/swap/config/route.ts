import { getSwapServices } from "@/swap";
import { newCorrelationId, respondError } from "../_lib/http";

export async function GET() {
  const correlationId = newCorrelationId();
  try {
    const config = getSwapServices().swapService.getConfig();
    return Response.json(config);
  } catch (e) {
    return respondError(e, correlationId);
  }
}

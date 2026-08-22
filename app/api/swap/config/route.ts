import type { NextRequest } from "next/server";
import { getSwapServices } from "@/swap";
import { getClientIp, newCorrelationId, respondError, swapRateLimit } from "../_lib/http";

export async function GET(req: NextRequest) {
  const correlationId = newCorrelationId();
  try {
    // Cheap in-process read, but it was the one unmetered app/api endpoint —
    // meter it like the sibling swap reads so it can't be used as a free probe.
    if (!(await swapRateLimit(`swap-config:ip:${getClientIp(req)}`, 120, 60_000))) {
      return Response.json({ error: "Too many requests." }, { status: 429 });
    }
    const config = getSwapServices().swapService.getConfig();
    return Response.json(config);
  } catch (e) {
    return respondError(e, correlationId);
  }
}

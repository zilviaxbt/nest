import type { NextRequest } from "next/server";
import { requireWalletSession } from "@/app/api/_lib/session";
import { getSwapServices, SwapError } from "@/swap";
import {
  getClientIp,
  newCorrelationId,
  parseJsonBody,
  respondError,
  swapRateLimit,
} from "../../_lib/http";
import { submissionRequestSchema } from "../../_lib/schemas";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ swapId: string }> }
) {
  const correlationId = newCorrelationId();
  try {
    const session = await requireWalletSession(req);
    if (!session.ok) return session.response;
    const { swapId } = await context.params;
    const ip = getClientIp(req);
    if (!(await swapRateLimit(`submission:ip:${ip}`, 30, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many submission reports.", {
        detail: { limiter: "nest-api" },
      });
    }
    const parsed = submissionRequestSchema.safeParse(await parseJsonBody(req));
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
      session.address,
    );
    return Response.json(result);
  } catch (e) {
    return respondError(e, correlationId);
  }
}

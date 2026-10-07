import type { NextRequest } from "next/server";
import { getAddress } from "viem";
import { requireWalletSession } from "@/app/api/_lib/session";
import { getSwapServices, SwapError } from "@/swap";
import {
  getClientIp,
  newCorrelationId,
  parseJsonBody,
  respondError,
  swapRateLimit,
  type SwapOpsContext,
} from "../_lib/http";
import { approvalRequestSchema } from "../_lib/schemas";

export async function POST(req: NextRequest) {
  const correlationId = newCorrelationId();
  const ctx: SwapOpsContext = { stage: "approval", route: "/api/swap/approval", startedAt: Date.now() };
  try {
    const session = await requireWalletSession(req);
    if (!session.ok) return session.response;
    const ip = getClientIp(req);
    if (!(await swapRateLimit(`approval:ip:${ip}`, 60, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many approval checks.", {
        detail: { limiter: "nest-api" },
      });
    }
    const parsed = approvalRequestSchema.safeParse(await parseJsonBody(req));
    if (!parsed.success) {
      throw new SwapError("VALIDATION_ERROR", "Invalid approval request.", {
        detail: parsed.error.flatten(),
      });
    }
    const walletAddress = getAddress(parsed.data.walletAddress);
    if (walletAddress.toLowerCase() !== session.address.toLowerCase()) throw new SwapError("WALLET_MISMATCH", "Authorize the connected wallet.");
    ctx.walletAddress = walletAddress;
    if (!(await swapRateLimit(`approval:wallet:${walletAddress.toLowerCase()}`, 60, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many approval checks for this wallet.", {
        detail: { limiter: "nest-api" },
      });
    }
    const approval = await getSwapServices().swapService.approval(
      parsed.data.quoteId,
      walletAddress
    );
    return Response.json(approval);
  } catch (e) {
    return respondError(e, correlationId, ctx);
  }
}

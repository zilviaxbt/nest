import type { NextRequest } from "next/server";
import { isAddress, getAddress } from "viem";
import { getSwapServices, SwapError } from "@/swap";
import { TokenResolver } from "@/swap/services/token-resolver";
import { getClientIp, newCorrelationId, respondError, swapRateLimit } from "../_lib/http";

// A single resolver instance is enough; it caches metadata internally.
const resolver = new TokenResolver();

export async function GET(req: NextRequest) {
  const correlationId = newCorrelationId();
  try {
    // Touch services to ensure config is validated/loaded.
    getSwapServices();
    const ip = getClientIp(req);
    if (!(await swapRateLimit(`token:ip:${ip}`, 120, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many token lookups.", {
        detail: { limiter: "nest-api" },
      });
    }
    const { searchParams } = req.nextUrl;
    const chainId = Number(searchParams.get("chainId"));
    const address = searchParams.get("address") ?? "";
    if (!Number.isInteger(chainId) || chainId <= 0) {
      throw new SwapError("UNSUPPORTED_CHAIN", "Invalid chain id.");
    }
    if (!isAddress(address)) {
      throw new SwapError("INVALID_TOKEN", "Invalid token address.");
    }
    const token = await resolver.resolve(chainId, getAddress(address));
    return Response.json({ token });
  } catch (e) {
    return respondError(e, correlationId);
  }
}

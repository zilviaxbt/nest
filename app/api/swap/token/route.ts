import type { NextRequest } from "next/server";
import { isAddress, getAddress } from "viem";
import { getSwapServices, SwapError } from "@/swap";
import { isRestrictedRegion } from "@/swap/domain/region-policy";
import { classifyStockToken, noteUnlistedStockToken } from "@/swap/domain/stock-tokens";
import { TokenResolver } from "@/swap/services/token-resolver";
import { privateNoStore } from "@/lib/http/cache-headers";
import type { SwapTokenResponse } from "@/lib/swap/types";
import { getClientIp, newCorrelationId, respondError, swapRateLimit } from "../_lib/http";
import { swapRequestContext } from "../_lib/region";

// A single resolver instance is enough; it caches metadata internally.
const resolver = new TokenResolver();

/**
 * Resolves a TokenRef and tells THIS viewer whether they may swap it. The swap
 * ticket calls this for both sides on every selection, deep link and flip,
 * before any quote can fire, so the region flag is known before a quote and
 * needs no extra endpoint or polling. Always a 200 when the token resolves (an
 * error would blank the token pill); never a 451, and never logs a refusal (a
 * flag is not one). Per viewer, so `private, no-store`; the country itself is
 * never returned. The server still refuses at quote, approval and execute.
 */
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
    const region = swapRequestContext(req.headers);
    const { token, codeHash } = await resolver.resolveIdentity(chainId, getAddress(address));
    const stock = classifyStockToken(token.chainId, token.address, codeHash);
    noteUnlistedStockToken(token, stock);
    const body: SwapTokenResponse = {
      token,
      restriction: stock.isStock && isRestrictedRegion(region) ? { code: "REGION_RESTRICTED" } : null,
    };
    return Response.json(body, { headers: privateNoStore() });
  } catch (e) {
    return respondError(e, correlationId);
  }
}

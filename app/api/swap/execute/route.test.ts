import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/swap/observability/ops-reporter", () => ({
  reportSwapEvent: vi.fn(),
  reportUniswapCall: vi.fn(),
  normalizeUniswapPath: (p: string) => p,
}));

import { POST } from "@/app/api/swap/execute/route";
import { resetMemoryRateLimits } from "@/lib/rate-limit";
import { getSwapServices, resetSwapConfigCache, resetSwapServices } from "@/swap";
import { resetRegionConfigCache } from "@/swap/config/region-config";
import { makeTokenRef } from "@/swap/domain/token-ref";
import type { StoredSwapQuote } from "@/swap/domain/types";
import { setSwapProviderForTests } from "@/swap/provider/provider-factory";
import type { SwapProvider } from "@/swap/provider/swap-provider";
import { NVDA, TEST_EDGE_SECRET, USDG } from "@/swap/testing/region-fixtures";

const WALLET = "0x1111111111111111111111111111111111111111" as `0x${string}`;

function nvdaQuote(): StoredSwapQuote {
  const now = Date.now();
  return {
    id: "quote-route-nvda",
    provider: "UNISWAP",
    correlationId: "corr",
    walletAddress: WALLET,
    recipient: WALLET,
    tokenIn: makeTokenRef({ chainId: 4663, address: USDG, symbol: "USDG", decimals: 6 }),
    tokenOut: makeTokenRef({ chainId: 4663, address: NVDA, symbol: "NVDA", decimals: 18 }),
    tokenInChainId: 4663,
    tokenOutChainId: 4663,
    amountIn: "1000000",
    expectedAmountOut: "5000000000000000",
    tradeType: "EXACT_INPUT",
    slippageBps: 50,
    routeKind: "CLASSIC",
    requiresPermitSignature: false,
    permitTypedData: null,
    permit2Disabled: false,
    feeMode: "NO_FEE",
    feeBps: 0,
    providerPayload: {},
    stockTokens: { tokenIn: null, tokenOut: "list" },
    createdAt: now,
    expiresAt: now + 30_000,
  };
}

const getApprovalStatus = vi.fn();
const buildExecution = vi.fn();

beforeEach(() => {
  resetMemoryRateLimits();
  resetSwapConfigCache();
  resetRegionConfigCache();
  resetSwapServices();
  getApprovalStatus.mockReset();
  buildExecution.mockReset();
  vi.stubEnv("NEST_SWAP_ENABLED", "true");
  vi.stubEnv("SWAP_EDGE_GEO_SECRET", TEST_EDGE_SECRET);
  setSwapProviderForTests({ name: "UNISWAP", getApprovalStatus, buildExecution } as unknown as SwapProvider);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  setSwapProviderForTests(null);
  resetSwapServices();
  resetSwapConfigCache();
  resetRegionConfigCache();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/swap/execute region block", () => {
  it("T-RX1: a US execute of a stored NVDA quote is refused with 451, uncached, and the quote stays unspent", async () => {
    const { quoteStore } = getSwapServices();
    await quoteStore.put(nvdaQuote());

    const res = await POST(
      new NextRequest("http://localhost/api/swap/execute", {
        method: "POST",
        headers: { "content-type": "application/json", "x-nest-edge-geo": `v1|US|${TEST_EDGE_SECRET}` },
        body: JSON.stringify({ quoteId: "quote-route-nvda", walletAddress: WALLET }),
      })
    );

    expect(res.status).toBe(451);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("link")).toBe('</>; rel="blocked-by"');
    expect(await res.json()).toMatchObject({
      code: "REGION_RESTRICTED",
      token: { chainId: 4663, address: NVDA, symbol: "NVDA" },
    });
    expect(getApprovalStatus).not.toHaveBeenCalled();
    expect(buildExecution).not.toHaveBeenCalled();
    expect((await quoteStore.get("quote-route-nvda"))?.consumedAt).toBeUndefined();
  });
});

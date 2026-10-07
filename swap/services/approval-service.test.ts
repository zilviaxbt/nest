import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalService } from "./approval-service";
import { InMemoryQuoteStore } from "../stores/quote-store";
import { makeTokenRef } from "../domain/token-ref";
import { resetRegionConfigCache } from "../config/region-config";
import type { SwapRequestContext } from "../domain/region-policy";
import type { StoredSwapQuote } from "../domain/types";
import type { SwapProvider } from "../provider/swap-provider";
import { NVDA, USDG } from "../testing/region-fixtures";

const WALLET = "0x1111111111111111111111111111111111111111" as `0x${string}`;

function nvdaQuote(): StoredSwapQuote {
  const now = Date.now();
  return {
    id: "quote-nvda",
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

async function setup() {
  const quoteStore = new InMemoryQuoteStore();
  await quoteStore.put(nvdaQuote());
  const getApprovalStatus = vi.fn(async () => ({ kind: "NONE" as const }));
  const service = new ApprovalService({ provider: { name: "UNISWAP", getApprovalStatus } as unknown as SwapProvider, quoteStore });
  return { service, getApprovalStatus };
}

beforeEach(() => {
  resetRegionConfigCache();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  resetRegionConfigCache();
});

describe("ApprovalService region gate", () => {
  it("T-A1: refuses a US approval check for an NVDA quote without calling /check_approval", async () => {
    const US: SwapRequestContext = { country: "US", countryReason: "edge" };
    const { service, getApprovalStatus } = await setup();
    await expect(service.getApproval("quote-nvda", WALLET, US)).rejects.toMatchObject({
      code: "REGION_RESTRICTED",
      httpStatus: 451,
      token: { address: NVDA, symbol: "NVDA" },
      detail: { stage: "approval" },
    });
    expect(getApprovalStatus).not.toHaveBeenCalled();
  });

  it("T-A2: passes an allowed region through to the provider", async () => {
    const DE: SwapRequestContext = { country: "DE", countryReason: "edge" };
    const { service, getApprovalStatus } = await setup();
    await expect(service.getApproval("quote-nvda", WALLET, DE)).resolves.toEqual({ kind: "NONE" });
    expect(getApprovalStatus).toHaveBeenCalledTimes(1);
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseUnits } from "viem";
import { QuoteService } from "./quote-service";
import { SwapAnalyticsService } from "./swap-analytics-service";
import { FeeTierService } from "./fee-tier-service";
import { NestHoldingsService } from "./nest-holdings-service";
import { InMemoryQuoteStore } from "../stores/quote-store";
import { MockSwapProvider } from "../provider/mock-swap-provider";
import type { TokenResolver } from "./token-resolver";
import { makeTokenRef, type TokenRef } from "../domain/token-ref";
import { resetSwapConfigCache } from "../config/swap-config";
import { SwapError } from "../domain/errors";
import type { SwapRequestContext } from "../domain/region-policy";
import type { NestQuoteRequest } from "@/lib/swap/types";
import type { SwapProvider } from "../provider/swap-provider";

const SWAPPER = "0x1111111111111111111111111111111111111111" as `0x${string}`;
const TREASURY = "0x2222222222222222222222222222222222222222";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as `0x${string}`;
const NATIVE = "0x0000000000000000000000000000000000000000" as `0x${string}`;
/** A verified, unrestricted country: these tests are about everything but the region block. */
const ALLOWED: SwapRequestContext = { country: "DE", countryReason: "edge" };

/** Deterministic resolver stub so tests never touch the network / RPC. */
function stubResolver(): TokenResolver {
  const resolve = async (chainId: number, address: string): Promise<TokenRef> => {
    if (address.toLowerCase() === NATIVE) {
      return makeTokenRef({ chainId, address: NATIVE, symbol: "ETH", name: "Ether", decimals: 18 });
    }
    return makeTokenRef({
      chainId,
      address,
      symbol: "USDC",
      name: "USD Coin",
      decimals: 6,
      verified: true,
    });
  };
  const resolveIdentity = async (chainId: number, address: string) => ({
    token: await resolve(chainId, address),
    codeHash: null,
  });
  return { resolve, resolveIdentity } as unknown as TokenResolver;
}

function makeService(provider: SwapProvider = new MockSwapProvider()) {
  return new QuoteService({
    provider,
    quoteStore: new InMemoryQuoteStore(),
    tokenResolver: stubResolver(),
    analytics: new SwapAnalyticsService(),
    // No NEST_TOKEN_ADDRESS in tests → discount disabled → standard fee, no RPC.
    feeTier: new FeeTierService(new NestHoldingsService()),
  });
}

describe("QuoteService", () => {
  beforeEach(() => {
    resetSwapConfigCache();
    process.env.NEST_SWAP_ENABLED = "true";
    process.env.NEST_TREASURY_ADDRESS = TREASURY;
    process.env.SWAP_CROSS_CHAIN_ENABLED = "true";
  });

  afterEach(() => {
    resetSwapConfigCache();
    delete process.env.NEST_SWAP_ENABLED;
    delete process.env.NEST_TREASURY_ADDRESS;
    delete process.env.SWAP_CROSS_CHAIN_ENABLED;
  });

  it("produces a same-chain classic quote with the Nest integrator fee", async () => {
    const svc = makeService();
    const req: NestQuoteRequest = {
      swapper: SWAPPER,
      tokenInChainId: 4663,
      tokenOutChainId: 4663,
      tokenIn: NATIVE,
      tokenOut: USDC,
      amount: parseUnits("1", 18).toString(),
      tradeType: "EXACT_INPUT",
    };
    const { quote } = await svc.createQuote(req, "corr-1", ALLOWED);
    expect(quote.executionKind).toBe("CLASSIC");
    expect(quote.routeKind).toBe("SAME_CHAIN");
    // No NEST_TOKEN_ADDRESS configured in tests → base Tier 1 fee (0.30%).
    expect(quote.nestFeeBps).toBe(30);
    expect(quote.nestFeeDisplay).toBe("0.30%");
    expect(BigInt(quote.amountOut)).toBeGreaterThan(BigInt(0));
    expect(quote.quoteId).toBeTruthy();
  });

  it("charges no Nest fee on cross-chain (chained) routes and discloses $0.00", async () => {
    const svc = makeService();
    const req: NestQuoteRequest = {
      swapper: SWAPPER,
      tokenInChainId: 1,
      tokenOutChainId: 4663,
      tokenIn: NATIVE,
      tokenOut: NATIVE,
      amount: parseUnits("1", 18).toString(),
      tradeType: "EXACT_INPUT",
    };
    const { quote } = await svc.createQuote(req, "corr-2", ALLOWED);
    expect(quote.executionKind).toBe("CHAINED");
    expect(quote.routeKind).toBe("CROSS_CHAIN");
    expect(quote.nestFeeBps).toBe(0);
    expect(quote.nestFeeDisplay).toBe("$0.00");
    expect(quote.warnings.some((w) => w.code === "CROSS_CHAIN_DELAY")).toBe(true);
  });

  it("rejects unsupported chains", async () => {
    const svc = makeService();
    const req: NestQuoteRequest = {
      swapper: SWAPPER,
      tokenInChainId: 137,
      tokenOutChainId: 4663,
      tokenIn: NATIVE,
      tokenOut: USDC,
      amount: "1000",
      tradeType: "EXACT_INPUT",
    };
    await expect(svc.createQuote(req, "corr-3", ALLOWED)).rejects.toMatchObject({ code: "UNSUPPORTED_CHAIN" });
  });

  it("rejects a zero amount", async () => {
    const svc = makeService();
    const req: NestQuoteRequest = {
      swapper: SWAPPER,
      tokenInChainId: 4663,
      tokenOutChainId: 4663,
      tokenIn: NATIVE,
      tokenOut: USDC,
      amount: "0",
      tradeType: "EXACT_INPUT",
    };
    await expect(svc.createQuote(req, "corr-4", ALLOWED)).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
  });

  it("rejects identical input/output tokens on the same chain", async () => {
    const svc = makeService();
    const req: NestQuoteRequest = {
      swapper: SWAPPER,
      tokenInChainId: 4663,
      tokenOutChainId: 4663,
      tokenIn: USDC,
      tokenOut: USDC,
      amount: parseUnits("1", 6).toString(),
      tradeType: "EXACT_INPUT",
    };
    await expect(svc.createQuote(req, "corr-5", ALLOWED)).rejects.toMatchObject({ code: "UNSUPPORTED_ROUTE" });
  });

  it("rejects slippage above the server maximum", async () => {
    const svc = makeService();
    const req: NestQuoteRequest = {
      swapper: SWAPPER,
      tokenInChainId: 4663,
      tokenOutChainId: 4663,
      tokenIn: NATIVE,
      tokenOut: USDC,
      amount: parseUnits("1", 18).toString(),
      tradeType: "EXACT_INPUT",
      slippageBps: 9999,
    };
    await expect(svc.createQuote(req, "corr-6", ALLOWED)).rejects.toMatchObject({ code: "INVALID_SLIPPAGE" });
  });

  it("propagates a provider no-route error", async () => {
    const noRouteProvider = {
      name: "MOCK" as const,
      getQuote: async () => {
        throw new SwapError("NO_ROUTE", "No route available for this trade right now.");
      },
    } as unknown as SwapProvider;
    const svc = makeService(noRouteProvider);
    const req: NestQuoteRequest = {
      swapper: SWAPPER,
      tokenInChainId: 4663,
      tokenOutChainId: 4663,
      tokenIn: NATIVE,
      tokenOut: USDC,
      amount: parseUnits("1", 18).toString(),
      tradeType: "EXACT_INPUT",
    };
    await expect(svc.createQuote(req, "corr-7", ALLOWED)).rejects.toMatchObject({ code: "NO_ROUTE" });
  });
});

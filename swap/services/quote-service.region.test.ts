import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAddress, keccak256, parseUnits, toHex } from "viem";

// The real Uniswap client reports every HTTP attempt to Nest Ops; keep that
// reporter (and its network flush) out of a unit test.
vi.mock("../observability/ops-reporter", () => ({
  reportSwapEvent: vi.fn(),
  reportUniswapCall: vi.fn(),
  normalizeUniswapPath: (p: string) => p,
}));

import { QuoteService } from "./quote-service";
import { SwapAnalyticsService } from "./swap-analytics-service";
import { FeeTierService } from "./fee-tier-service";
import { NestHoldingsService } from "./nest-holdings-service";
import type { TokenResolver, ResolvedToken } from "./token-resolver";
import { InMemoryQuoteStore } from "../stores/quote-store";
import { MockSwapProvider } from "../provider/mock-swap-provider";
import { UniswapClient } from "../provider/uniswap/uniswap-client";
import { UniswapSwapProvider } from "../provider/uniswap/uniswap-adapter";
import type { SwapProvider } from "../provider/swap-provider";
import { resetSwapConfigCache } from "../config/swap-config";
import { resetRegionConfigCache } from "../config/region-config";
import { resetUnlistedStockTokenNotes } from "../domain/stock-tokens";
import type { SwapRequestContext } from "../domain/region-policy";
import { makeTokenRef } from "../domain/token-ref";
import type { NestQuoteRequest } from "@/lib/swap/types";
import {
  HOOD_MEMECOIN,
  HOOD_MEMECOIN_CODEHASH,
  ISSUER_CODEHASH,
  NATIVE,
  NVDA,
  NVDA_CHECKSUM,
  NVDA_IMPOSTOR,
  NVDA_IMPOSTOR_CODEHASH,
  TSLA,
  UNLISTED_ISSUER_TOKEN,
  USDG,
} from "../testing/region-fixtures";

const SWAPPER = "0x1111111111111111111111111111111111111111" as `0x${string}`;
const TREASURY = "0x2222222222222222222222222222222222222222";

const US: SwapRequestContext = { country: "US", countryReason: "edge" };
const DE: SwapRequestContext = { country: "DE", countryReason: "edge" };
const UNKNOWN: SwapRequestContext = { country: null, countryReason: "missing" };

/** What the stub resolver "reads from chain" for each address: metadata plus the code's keccak256. */
const CHAIN: Record<string, { symbol: string; name: string; decimals: number; codeHash: `0x${string}` | null }> = {
  [NATIVE]: { symbol: "ETH", name: "Ether", decimals: 18, codeHash: null },
  [USDG]: { symbol: "USDG", name: "Global Dollar", decimals: 6, codeHash: keccak256(toHex("usdg runtime code")) },
  [NVDA]: { symbol: "NVDA", name: "NVIDIA • Robinhood Token", decimals: 18, codeHash: ISSUER_CODEHASH },
  [TSLA]: { symbol: "TSLA", name: "Tesla • Robinhood Token", decimals: 18, codeHash: ISSUER_CODEHASH },
  [HOOD_MEMECOIN]: { symbol: "HOOD", name: "HOOD", decimals: 18, codeHash: HOOD_MEMECOIN_CODEHASH },
  [NVDA_IMPOSTOR]: { symbol: "NVDA", name: "NVIDIA • Robinhood Token", decimals: 18, codeHash: NVDA_IMPOSTOR_CODEHASH },
  [UNLISTED_ISSUER_TOKEN]: { symbol: "NEWT", name: "New • Robinhood Token", decimals: 18, codeHash: ISSUER_CODEHASH },
};

function stubResolver() {
  const resolveIdentity = vi.fn(async (chainId: number, address: string): Promise<ResolvedToken> => {
    const entry = CHAIN[address.toLowerCase()];
    if (!entry) throw new Error(`unexpected token ${address}`);
    const { codeHash, ...meta } = entry;
    return { token: makeTokenRef({ chainId, address, ...meta }), codeHash };
  });
  const resolver = {
    resolveIdentity,
    resolve: async (chainId: number, address: string) => (await resolveIdentity(chainId, address)).token,
  } as unknown as TokenResolver;
  return { resolver, resolveIdentity };
}

/** The REAL Uniswap provider over a spy fetch, so "Uniswap was not called" is asserted at the HTTP layer. */
function uniswapWithSpyFetch(response: () => Response = () => new Response("{}", { status: 500 })) {
  const fetchImpl = vi.fn(async () => response());
  const provider = new UniswapSwapProvider(
    new UniswapClient({
      apiKey: "test-not-a-real-key",
      baseUrl: "https://trade-api.invalid/v1",
      universalRouterVersion: "2.1.1",
      timeoutMs: 1_000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
  );
  return { provider, fetchImpl };
}

function setup(provider: SwapProvider = new MockSwapProvider()) {
  const { resolver, resolveIdentity } = stubResolver();
  const quoteStore = new InMemoryQuoteStore();
  const service = new QuoteService({
    provider,
    quoteStore,
    tokenResolver: resolver,
    analytics: new SwapAnalyticsService(),
    feeTier: new FeeTierService(new NestHoldingsService()),
  });
  return { service, quoteStore, resolveIdentity };
}

function request(tokenIn: string, tokenOut: string, overrides: Partial<NestQuoteRequest> = {}): NestQuoteRequest {
  return {
    swapper: SWAPPER,
    tokenInChainId: 4663,
    tokenOutChainId: 4663,
    tokenIn: tokenIn as `0x${string}`,
    tokenOut: tokenOut as `0x${string}`,
    amount: tokenIn.toLowerCase() === USDG ? "1000000" : parseUnits("1", 18).toString(),
    tradeType: "EXACT_INPUT",
    ...overrides,
  };
}

beforeEach(() => {
  resetSwapConfigCache();
  resetRegionConfigCache();
  resetUnlistedStockTokenNotes();
  process.env.NEST_SWAP_ENABLED = "true";
  process.env.NEST_TREASURY_ADDRESS = TREASURY;
  process.env.SWAP_CROSS_CHAIN_ENABLED = "true";
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  resetSwapConfigCache();
  resetRegionConfigCache();
  delete process.env.NEST_SWAP_ENABLED;
  delete process.env.NEST_TREASURY_ADDRESS;
  delete process.env.SWAP_CROSS_CHAIN_ENABLED;
  vi.restoreAllMocks();
});

describe("QuoteService region gates", () => {
  it("T-Q1: a US buy USDG→NVDA is refused with 451 before any I/O: no RPC, no Uniswap call", async () => {
    const { provider, fetchImpl } = uniswapWithSpyFetch();
    const { service, resolveIdentity } = setup(provider);

    await expect(service.createQuote(request(USDG, NVDA), "corr", US)).rejects.toMatchObject({
      code: "REGION_RESTRICTED",
      httpStatus: 451,
      retryable: false,
      token: { chainId: 4663, address: NVDA, symbol: "NVDA" },
      detail: { stage: "quote", stockSource: "list" },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(resolveIdentity).not.toHaveBeenCalled(); // gate A runs before resolution
  });

  it("T-Q2: a US sell NVDA→USDG is refused the same way", async () => {
    const { provider, fetchImpl } = uniswapWithSpyFetch();
    const { service, resolveIdentity } = setup(provider);

    await expect(service.createQuote(request(NVDA, USDG), "corr", US)).rejects.toMatchObject({
      code: "REGION_RESTRICTED",
      httpStatus: 451,
      token: { address: NVDA, symbol: "NVDA" },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(resolveIdentity).not.toHaveBeenCalled();
  });

  it("T-Q3: a DE buy is a normal quote, and the stored quote remembers the verdict", async () => {
    const { service, quoteStore } = setup();
    const { quote } = await service.createQuote(request(USDG, NVDA), "corr", DE);
    expect(quote.tokenOut.symbol).toBe("NVDA");
    expect((await quoteStore.get(quote.quoteId))?.stockTokens).toEqual({ tokenIn: null, tokenOut: "list" });
  });

  it("T-Q4: a US ETH→memecoin swap is unaffected (and the spy-fetch provider really is wired)", async () => {
    const { service, quoteStore } = setup();
    const { quote } = await service.createQuote(request(NATIVE, HOOD_MEMECOIN), "corr", US);
    expect(quote.tokenOut.symbol).toBe("HOOD");
    expect((await quoteStore.get(quote.quoteId))?.stockTokens).toEqual({ tokenIn: null, tokenOut: null });

    // Positive control: the same request through the real provider reaches Uniswap exactly once.
    const { provider, fetchImpl } = uniswapWithSpyFetch(() => new Response("{}", { status: 400 }));
    await expect(setup(provider).service.createQuote(request(NATIVE, HOOD_MEMECOIN), "corr", US)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("T-Q5: lower-case and checksummed addresses are both refused", async () => {
    for (const tokenOut of [NVDA, NVDA_CHECKSUM]) {
      const { provider, fetchImpl } = uniswapWithSpyFetch();
      await expect(setup(provider).service.createQuote(request(USDG, tokenOut), "corr", US), tokenOut).rejects.toMatchObject({
        code: "REGION_RESTRICTED",
        token: { address: NVDA },
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
    // The input side too.
    await expect(setup().service.createQuote(request(getAddress(NVDA), USDG), "corr", US)).rejects.toMatchObject({
      code: "REGION_RESTRICTED",
    });
  });

  it("T-Q6: cross-chain ETH on Ethereum → NVDA on Robinhood Chain is refused (destination checked)", async () => {
    const { provider, fetchImpl } = uniswapWithSpyFetch();
    const { service, resolveIdentity } = setup(provider);
    await expect(
      service.createQuote(request(NATIVE, NVDA, { tokenInChainId: 1, tokenOutChainId: 4663 }), "corr", US)
    ).rejects.toMatchObject({ code: "REGION_RESTRICTED", token: { chainId: 4663, address: NVDA } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(resolveIdentity).not.toHaveBeenCalled();
  });

  it("T-Q7: a memecoin named NVDA that is not the issuer's token gets a normal quote", async () => {
    const { service } = setup();
    const { quote } = await service.createQuote(request(USDG, NVDA_IMPOSTOR), "corr", US);
    expect(quote.tokenOut.symbol).toBe("NVDA");
    expect(quote.tokenOut.name).toBe("NVIDIA • Robinhood Token");
  });

  it("T-Q8: an issuer token missing from the registry is caught by its codehash at gate B", async () => {
    const { provider, fetchImpl } = uniswapWithSpyFetch();
    const { service, resolveIdentity } = setup(provider);
    await expect(service.createQuote(request(USDG, UNLISTED_ISSUER_TOKEN), "corr", US)).rejects.toMatchObject({
      code: "REGION_RESTRICTED",
      token: { address: UNLISTED_ISSUER_TOKEN, symbol: "NEWT" },
      detail: { stockSource: "codehash", blockedToken: `4663:${UNLISTED_ISSUER_TOKEN}` },
    });
    expect(resolveIdentity).toHaveBeenCalledTimes(2);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("T-Q9: an unknown country is refused for Stock Tokens only", async () => {
    await expect(setup().service.createQuote(request(USDG, NVDA), "corr", UNKNOWN)).rejects.toMatchObject({
      code: "REGION_RESTRICTED",
      detail: { country: "unknown", countryReason: "missing" },
    });
    const { quote } = await setup().service.createQuote(request(NATIVE, USDG), "corr", UNKNOWN);
    expect(quote.tokenOut.symbol).toBe("USDG");
  });

  it("T-Q10: NVDA→TSLA names the input token (Uniswap's precedence)", async () => {
    await expect(setup().service.createQuote(request(NVDA, TSLA), "corr", US)).rejects.toMatchObject({
      code: "REGION_RESTRICTED",
      token: { symbol: "NVDA" },
    });
  });
});

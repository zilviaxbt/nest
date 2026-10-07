import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

vi.mock("@/swap/observability/ops-reporter", () => ({
  reportSwapEvent: vi.fn(),
  reportUniswapCall: vi.fn(),
  normalizeUniswapPath: (p: string) => p,
}));
vi.mock("@/swap/services/token-resolver", async () => ({
  TokenResolver: (await import("@/swap/testing/stub-token-resolver")).StubTokenResolver,
}));

import { POST } from "@/app/api/swap/quote/route";
import { resetMemoryRateLimits } from "@/lib/rate-limit";
import { resetSwapConfigCache, resetSwapServices } from "@/swap";
import { resetRegionConfigCache } from "@/swap/config/region-config";
import { MockSwapProvider } from "@/swap/provider/mock-swap-provider";
import { setSwapProviderForTests } from "@/swap/provider/provider-factory";
import { StubTokenResolver } from "@/swap/testing/stub-token-resolver";
import { NVDA, NVDA_CHECKSUM, TEST_EDGE_SECRET, USDG, USDG_CHECKSUM } from "@/swap/testing/region-fixtures";

const SWAPPER = "0x1111111111111111111111111111111111111111";
const BUY_NVDA = {
  swapper: SWAPPER,
  tokenInChainId: 4663,
  tokenOutChainId: 4663,
  tokenIn: USDG_CHECKSUM,
  tokenOut: NVDA_CHECKSUM,
  amount: "1000000", // 1 USDG (6 decimals)
  tradeType: "EXACT_INPUT",
};

function quoteRequest(headers: Record<string, string>, body: Record<string, unknown> = BUY_NVDA): NextRequest {
  return new NextRequest("http://localhost/api/swap/quote", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}
const edge = (country: string, secret: string = TEST_EDGE_SECRET) => ({ "x-nest-edge-geo": `v1|${country}|${secret}` });

let provider: MockSwapProvider;
let getQuote: MockInstance<MockSwapProvider["getQuote"]>;

beforeEach(() => {
  resetMemoryRateLimits();
  resetSwapConfigCache();
  resetRegionConfigCache();
  resetSwapServices();
  StubTokenResolver.calls = [];
  vi.stubEnv("NEST_SWAP_ENABLED", "true");
  vi.stubEnv("NEST_TREASURY_ADDRESS", "0x2222222222222222222222222222222222222222");
  vi.stubEnv("ROBINHOOD_RPC_URL", ""); // smart-account detection stays offline
  vi.stubEnv("SWAP_EDGE_GEO_SECRET", TEST_EDGE_SECRET);
  provider = new MockSwapProvider();
  getQuote = vi.spyOn(provider, "getQuote");
  setSwapProviderForTests(provider);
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

async function expectRefused(res: Response) {
  expect(res.status).toBe(451);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  const body = await res.json();
  expect(body).toMatchObject({ code: "REGION_RESTRICTED", retryable: false });
  expect(getQuote).not.toHaveBeenCalled();
  return body;
}

describe("POST /api/swap/quote region block", () => {
  it("T-R1: a US buy of NVDA gets the 451 contract and never reaches the provider", async () => {
    const res = await POST(quoteRequest(edge("US")));
    const body = await expectRefused(res);
    expect(Object.keys(body).sort()).toEqual(["code", "correlationId", "error", "retryable", "token"]);
    expect(body).toEqual({
      error: "Tokenized Stock not available in your region",
      code: "REGION_RESTRICTED",
      retryable: false,
      correlationId: expect.any(String),
      token: { chainId: 4663, address: NVDA, symbol: "NVDA" },
    });
    expect(res.headers.get("link")).toBe('</>; rel="blocked-by"');
    expect(StubTokenResolver.calls).toEqual([]); // refused before any RPC

    const refusals = vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).filter((l) => l.includes("region.refused"));
    expect(refusals).toHaveLength(1);
    expect(JSON.parse(refusals[0]!)).toMatchObject({
      route: "/api/swap/quote",
      country: "US",
      countryReason: "edge",
      stage: "quote",
      blockedToken: `4663:${NVDA}`,
    });
  });

  it("T-R2: a verified DE request gets a normal quote", async () => {
    const res = await POST(quoteRequest(edge("DE")));
    expect(res.status).toBe(200);
    const { quote } = await res.json();
    expect(quote.tokenOut).toMatchObject({ symbol: "NVDA", chainId: 4663 });
    expect(getQuote).toHaveBeenCalledTimes(1);
  });

  it("T-R3: no edge header means an unknown country: refused", async () => {
    await expectRefused(await POST(quoteRequest({})));
  });

  it("T-R4: client-sent country and forwarding headers are ignored; a forged edge header fails its secret", async () => {
    const res = await POST(
      quoteRequest({
        "cf-ipcountry": "DE",
        "x-forwarded-for": "85.214.132.117",
        "x-real-ip": "85.214.132.117",
        "x-nest-edge-geo": "v1|DE|wrong",
      })
    );
    await expectRefused(res);
  });

  it("T-R5: a deployment without the secret refuses even a well-formed DE header", async () => {
    vi.stubEnv("SWAP_EDGE_GEO_SECRET", "");
    resetRegionConfigCache();
    await expectRefused(await POST(quoteRequest(edge("DE"))));
  });

  it("T-R6: a lower-case NVDA address is refused too", async () => {
    const body = await expectRefused(await POST(quoteRequest(edge("US"), { ...BUY_NVDA, tokenIn: USDG, tokenOut: NVDA })));
    expect(body.token.address).toBe(NVDA);
  });

  it("leaves swaps without a Stock Token alone for a refused-country request", async () => {
    const res = await POST(
      quoteRequest(edge("US"), { ...BUY_NVDA, tokenIn: "0x0000000000000000000000000000000000000000", tokenOut: USDG_CHECKSUM, amount: "1000000000000000" })
    );
    expect(res.status).toBe(200);
  });
});

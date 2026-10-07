import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchQuote, fetchTokenRef, SwapClientError } from "./client";
import type { NestQuoteRequest } from "./types";

const NVDA = "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec";
const REQ: NestQuoteRequest = {
  swapper: "0x1111111111111111111111111111111111111111",
  tokenInChainId: 4663,
  tokenOutChainId: 4663,
  tokenIn: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  tokenOut: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
  amount: "1000000",
  tradeType: "EXACT_INPUT",
};

function stubFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => Response.json(body, { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("swap client and the region block", () => {
  it("T-L1: a 451 from /quote becomes a SwapClientError carrying the refused token", async () => {
    stubFetch(451, {
      error: "Tokenized Stock not available in your region",
      code: "REGION_RESTRICTED",
      retryable: false,
      correlationId: "corr-1",
      token: { chainId: 4663, address: NVDA, symbol: "NVDA" },
    });
    const err = await fetchQuote(REQ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SwapClientError);
    expect(err).toMatchObject({
      message: "Tokenized Stock not available in your region",
      code: "REGION_RESTRICTED",
      retryable: false,
      correlationId: "corr-1",
      token: { chainId: 4663, address: NVDA, symbol: "NVDA" },
    });
  });

  it("T-L2: fetchTokenRef passes the viewer's restriction through and never uses the HTTP cache", async () => {
    const token = { chainId: 4663, address: NVDA, symbol: "NVDA", name: "NVIDIA", decimals: 18, isNative: false };
    const fetchMock = stubFetch(200, { token, restriction: { code: "REGION_RESTRICTED" } });
    await expect(fetchTokenRef(4663, NVDA)).resolves.toEqual({ token, restriction: { code: "REGION_RESTRICTED" } });
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/swap/token?chainId=4663&address=${NVDA}`,
      expect.objectContaining({ cache: "no-store" })
    );

    // An older server that sends no field reads as unrestricted.
    stubFetch(200, { token });
    await expect(fetchTokenRef(4663, NVDA)).resolves.toEqual({ token, restriction: null });
  });

  it("T-L3: an error body without a code is still INTERNAL_ERROR (existing contract)", async () => {
    stubFetch(451, { error: "REGION_RESTRICTED", token: "NVDA" });
    const err = await fetchQuote(REQ).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "INTERNAL_ERROR", retryable: false });
    expect((err as SwapClientError).token).toBeUndefined();
  });
});

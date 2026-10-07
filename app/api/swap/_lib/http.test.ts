import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

vi.mock("@/swap/observability/ops-reporter", () => ({
  reportSwapEvent: vi.fn(),
  reportUniswapCall: vi.fn(),
  normalizeUniswapPath: (p: string) => p,
}));

import { respondError } from "./http";
import { SwapError } from "@/swap";
import { reportSwapEvent } from "@/swap/observability/ops-reporter";
import { resetRegionConfigCache } from "@/swap/config/region-config";
import { assertRegionAllows } from "@/swap/domain/region-policy";
import { classifyStockToken } from "@/swap/domain/stock-tokens";
import { NVDA, USDG } from "@/swap/testing/region-fixtures";

const WALLET = "0x1234567890abcdef1234567890abcdef1234abcd";
let warn: MockInstance<typeof console.warn>;

function regionRefusal(): SwapError {
  try {
    assertRegionAllows(
      { country: "US", countryReason: "edge" },
      { chainId: 4663, address: USDG, symbol: "USDG", stock: classifyStockToken(4663, USDG) },
      { chainId: 4663, address: NVDA, symbol: "NVDA", stock: classifyStockToken(4663, NVDA) },
      "quote"
    );
  } catch (e) {
    return e as SwapError;
  }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  resetRegionConfigCache();
  vi.mocked(reportSwapEvent).mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  resetRegionConfigCache();
});

describe("respondError", () => {
  it("T-H1: a REGION_RESTRICTED refusal is a 451 with one region.refused line, no IP and no ops failure", async () => {
    const res = respondError(regionRefusal(), "corr-451", {
      stage: "quote",
      route: "/api/swap/quote",
      walletAddress: WALLET,
      startedAt: Date.now(),
    });

    expect(res.status).toBe(451);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("link")).toBe('</>; rel="blocked-by"');
    expect(await res.json()).toEqual({
      error: "Tokenized Stock not available in your region",
      code: "REGION_RESTRICTED",
      retryable: false,
      correlationId: "corr-451",
      token: { chainId: 4663, address: NVDA, symbol: "NVDA" },
    });

    expect(warn).toHaveBeenCalledTimes(1);
    const line = JSON.parse(String(warn.mock.calls[0]![0])) as Record<string, unknown>;
    expect(line).toMatchObject({
      level: "warn",
      scope: "swap",
      message: "region.refused",
      correlationId: "corr-451",
      route: "/api/swap/quote",
      walletAddress: "0x1234…abcd", // the logger truncates wallets
      country: "US",
      countryReason: "edge",
      stage: "quote",
      tokenIn: `4663:${USDG}`,
      tokenOut: `4663:${NVDA}`,
      blockedToken: `4663:${NVDA}`,
      blockedSymbol: "NVDA",
      stockSource: "list",
    });
    expect(new Date(String(line.ts)).toISOString()).toBe(line.ts);
    expect(Object.keys(line).some((k) => /^ip$|ip[A-Z_]|[a-z]Ip$/.test(k))).toBe(false);
    expect(JSON.stringify(line)).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
    expect(reportSwapEvent).not.toHaveBeenCalled();
  });

  it("T-H2: other swap errors still report an ops failure, and are no longer cacheable", async () => {
    const res = respondError(new SwapError("NO_ROUTE", "No route available for this trade right now."), "corr-nr", {
      stage: "quote",
      route: "/api/swap/quote",
    });
    expect(res.status).toBe(422);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("link")).toBeNull();
    expect(reportSwapEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: "failure", code: "NO_ROUTE" }));
    const body = await res.json();
    expect(body).not.toHaveProperty("token");

    // A 404 is cacheable by default too.
    const missing = respondError(new SwapError("QUOTE_NOT_FOUND", "Quote not found or expired."), "corr-404");
    expect(missing.headers.get("cache-control")).toBe("private, no-store");
  });

  it("T-H3: an unexpected error is a 500 that is not cacheable", async () => {
    const res = respondError(new Error("boom"), "corr-500");
    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toMatchObject({ code: "INTERNAL_ERROR", correlationId: "corr-500" });
  });
});

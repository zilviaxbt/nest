import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/swap/observability/ops-reporter", () => ({
  reportSwapEvent: vi.fn(),
  reportUniswapCall: vi.fn(),
  normalizeUniswapPath: (p: string) => p,
}));
vi.mock("@/swap/services/token-resolver", async () => ({
  TokenResolver: (await import("@/swap/testing/stub-token-resolver")).StubTokenResolver,
}));

import { GET } from "@/app/api/swap/token/route";
import { resetMemoryRateLimits } from "@/lib/rate-limit";
import { resetSwapConfigCache, resetSwapServices } from "@/swap";
import { resetRegionConfigCache } from "@/swap/config/region-config";
import { setSwapProviderForTests } from "@/swap/provider/provider-factory";
import { MockSwapProvider } from "@/swap/provider/mock-swap-provider";
import { resetUnlistedStockTokenNotes } from "@/swap/domain/stock-tokens";
import {
  HOOD_MEMECOIN,
  NVDA,
  NVDA_CHECKSUM,
  TEST_EDGE_SECRET,
  UNLISTED_ISSUER_TOKEN,
  USDG,
} from "@/swap/testing/region-fixtures";

function tokenRequest(address: string, country?: string): NextRequest {
  const headers: Record<string, string> = {};
  if (country) headers["x-nest-edge-geo"] = `v1|${country}|${TEST_EDGE_SECRET}`;
  return new NextRequest(`http://localhost/api/swap/token?chainId=4663&address=${address}`, { headers });
}

const statuses: number[] = [];
async function lookup(address: string, country?: string) {
  const res = await GET(tokenRequest(address, country));
  statuses.push(res.status);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  return res.json();
}

beforeEach(() => {
  resetMemoryRateLimits();
  resetSwapConfigCache();
  resetRegionConfigCache();
  resetSwapServices();
  resetUnlistedStockTokenNotes();
  vi.stubEnv("NEST_SWAP_ENABLED", "true");
  vi.stubEnv("SWAP_EDGE_GEO_SECRET", TEST_EDGE_SECRET);
  setSwapProviderForTests(new MockSwapProvider());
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

describe("GET /api/swap/token region flag", () => {
  it("T-T1: flags NVDA for a US viewer, as a 200 the viewer's browser may not cache", async () => {
    const body = await lookup(NVDA_CHECKSUM, "US");
    expect(body).toEqual({
      token: expect.objectContaining({ chainId: 4663, symbol: "NVDA", address: NVDA_CHECKSUM }),
      restriction: { code: "REGION_RESTRICTED" },
    });
    expect(JSON.stringify(body)).not.toContain('"US"'); // the country is never returned
  });

  it("T-T2: no flag for a DE viewer", async () => {
    expect((await lookup(NVDA, "DE")).restriction).toBeNull();
  });

  it("T-T3: no flag on a memecoin or a stablecoin, even for a US viewer", async () => {
    expect((await lookup(HOOD_MEMECOIN, "US")).restriction).toBeNull();
    expect((await lookup(USDG, "US")).restriction).toBeNull();
  });

  it("T-T4: flags an unlisted issuer token by its codehash, and reports it once", async () => {
    expect((await lookup(UNLISTED_ISSUER_TOKEN, "US")).restriction).toEqual({ code: "REGION_RESTRICTED" });
    expect((await lookup(UNLISTED_ISSUER_TOKEN, "DE")).restriction).toBeNull();
    const unlisted = vi
      .mocked(console.warn)
      .mock.calls.map((c) => String(c[0]))
      .filter((l) => l.includes("stock_token.unlisted"));
    expect(unlisted).toHaveLength(1);
  });

  it("flags NVDA for an unknown country (no edge header)", async () => {
    expect((await lookup(NVDA)).restriction).toEqual({ code: "REGION_RESTRICTED" });
  });

  it("T-T5: never answers 451, and never logs a refusal (a flag is not one)", async () => {
    await lookup(NVDA, "US");
    await lookup(NVDA);
    expect(statuses.every((s) => s !== 451)).toBe(true);
    const refusals = vi
      .mocked(console.warn)
      .mock.calls.filter((c) => String(c[0]).includes("region.refused"));
    expect(refusals).toHaveLength(0);
  });

  it("keeps its existing error contract, now uncached", async () => {
    const res = await GET(new NextRequest("http://localhost/api/swap/token?chainId=4663&address=nope"));
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toMatchObject({ code: "INVALID_TOKEN" });
  });
});

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/pair/[poolName]/trades/route";
import { resetMemoryCache } from "@/lib/indexer/cache";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

// The BFF must never reach a live backend from a test. This route goes through
// the service container rather than fetchUpstream, so the mock sits there.
const fetchPoolTrades = vi.hoisted(() => vi.fn());
vi.mock("@/blockchain", () => ({
  getServices: () => ({ trades: { fetchPoolTrades } }),
}));

function req(
  pool: string,
  search = "",
): [NextRequest, { params: Promise<{ poolName: string }> }] {
  return [
    new NextRequest(`http://localhost/api/pair/${pool}/trades${search}`),
    { params: Promise.resolve({ poolName: pool }) },
  ];
}

beforeEach(() => {
  fetchPoolTrades.mockReset();
  resetMemoryCache();
  resetMemoryRateLimits();
});

describe("GET /api/pair/[poolName]/trades", () => {
  it("serves repeat polls within the TTL from one backend query", async () => {
    fetchPoolTrades.mockResolvedValueOnce([{ tx: "0x1" }]);

    const first = await GET(...req("EGG-WETH"));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual([{ tx: "0x1" }]);
    // The tape's response stays byte-identical to the uncached era — the
    // cache is server-side only, so no Cache-Control header appears.
    expect(first.headers.get("cache-control")).toBeNull();
    expect(fetchPoolTrades).toHaveBeenCalledWith("EGG-WETH", 50);

    const second = await GET(...req("EGG-WETH"));
    expect(await second.json()).toEqual([{ tx: "0x1" }]);
    expect(fetchPoolTrades).toHaveBeenCalledTimes(1);
  });

  it("collapses concurrent polls of one pair into a single flight", async () => {
    fetchPoolTrades.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve([{ tx: "0x1" }]), 25)),
    );

    const [a, b] = await Promise.all([GET(...req("EGG-WETH")), GET(...req("EGG-WETH"))]);
    expect(await a.json()).toEqual([{ tx: "0x1" }]);
    expect(await b.json()).toEqual([{ tx: "0x1" }]);
    expect(fetchPoolTrades).toHaveBeenCalledTimes(1);
  });

  it("caches per (pair, limit), not across keys", async () => {
    fetchPoolTrades.mockResolvedValueOnce([{ pool: "a" }]);
    fetchPoolTrades.mockResolvedValueOnce([{ pool: "b" }]);
    fetchPoolTrades.mockResolvedValueOnce([{ pool: "a" }, { pool: "a" }]);

    expect(await (await GET(...req("AAA-WETH"))).json()).toEqual([{ pool: "a" }]);
    expect(await (await GET(...req("BBB-WETH"))).json()).toEqual([{ pool: "b" }]);
    expect(await (await GET(...req("AAA-WETH", "?limit=100"))).json()).toEqual([
      { pool: "a" },
      { pool: "a" },
    ]);
    expect(fetchPoolTrades).toHaveBeenCalledTimes(3);
    expect(fetchPoolTrades).toHaveBeenLastCalledWith("AAA-WETH", 100);

    // The default-limit entry is still warm alongside the limit=100 one.
    expect(await (await GET(...req("AAA-WETH"))).json()).toEqual([{ pool: "a" }]);
    expect(fetchPoolTrades).toHaveBeenCalledTimes(3);
  });

  it("passes backend failures through uncached", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      fetchPoolTrades.mockRejectedValueOnce(new Error("indexer down"));
      fetchPoolTrades.mockResolvedValueOnce([]);

      const errored = await GET(...req("EGG-WETH"));
      expect(errored.status).toBe(500);
      expect((await errored.json()).error).toBe("Server error");

      // The failure was not cached: the next poll recovers immediately.
      const recovered = await GET(...req("EGG-WETH"));
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual([]);
      expect(fetchPoolTrades).toHaveBeenCalledTimes(2);
    } finally {
      quiet.mockRestore();
    }
  });
});

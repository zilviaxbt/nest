import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/live-trades/route";
import { resetMemoryCache } from "@/lib/indexer/cache";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

// The BFF must never reach a live backend from a test. This route goes through
// the service container rather than fetchUpstream, so the mock sits there.
const fetchRecentTrades = vi.hoisted(() => vi.fn());
vi.mock("@/blockchain", () => ({
  getServices: () => ({ trades: { fetchRecentTrades } }),
}));

function req(search = ""): NextRequest {
  return new NextRequest(`http://localhost/api/live-trades${search}`);
}

beforeEach(() => {
  fetchRecentTrades.mockReset();
  resetMemoryCache();
  resetMemoryRateLimits();
});

describe("GET /api/live-trades", () => {
  it("serves repeat polls within the TTL from one backend query", async () => {
    fetchRecentTrades.mockResolvedValueOnce([{ tx: "0x1" }]);

    const first = await GET(req());
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual([{ tx: "0x1" }]);
    expect(first.headers.get("cache-control")).toContain("s-maxage=5");
    expect(fetchRecentTrades).toHaveBeenCalledWith(100, undefined, undefined);

    const second = await GET(req());
    expect(await second.json()).toEqual([{ tx: "0x1" }]);
    expect(fetchRecentTrades).toHaveBeenCalledTimes(1);
  });

  it("collapses concurrent polls into a single flight", async () => {
    fetchRecentTrades.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve([{ tx: "0x1" }]), 25)),
    );

    const [a, b] = await Promise.all([GET(req()), GET(req())]);
    expect(await a.json()).toEqual([{ tx: "0x1" }]);
    expect(await b.json()).toEqual([{ tx: "0x1" }]);
    expect(fetchRecentTrades).toHaveBeenCalledTimes(1);
  });

  it("caches per (limit, sinceHours, minUsd), not across keys", async () => {
    fetchRecentTrades.mockResolvedValueOnce([{ key: "default" }]);
    fetchRecentTrades.mockResolvedValueOnce([{ key: "limit50" }]);
    fetchRecentTrades.mockResolvedValueOnce([{ key: "limit50since1" }]);
    fetchRecentTrades.mockResolvedValueOnce([{ key: "limit50since1min10" }]);

    expect(await (await GET(req())).json()).toEqual([{ key: "default" }]);
    expect(await (await GET(req("?limit=50"))).json()).toEqual([{ key: "limit50" }]);
    expect(await (await GET(req("?limit=50&sinceHours=1"))).json()).toEqual([
      { key: "limit50since1" },
    ]);
    // The floor changes which rows come back, so it must not share a cache
    // entry with the unfiltered feed at the same limit and window.
    expect(await (await GET(req("?limit=50&sinceHours=1&minUsd=10"))).json()).toEqual([
      { key: "limit50since1min10" },
    ]);
    expect(fetchRecentTrades).toHaveBeenCalledTimes(4);
    expect(fetchRecentTrades).toHaveBeenLastCalledWith(50, 1, 10);

    // All four entries stay warm side by side.
    expect(await (await GET(req("?limit=50"))).json()).toEqual([{ key: "limit50" }]);
    expect(fetchRecentTrades).toHaveBeenCalledTimes(4);
  });

  it("ignores a floor outside the offered steps rather than sharding the cache", async () => {
    fetchRecentTrades.mockResolvedValue([{ key: "unfiltered" }]);

    // 7 is not one of $1/$10/$100/$1000, so it is dropped and the request is
    // served as an unfiltered feed — not passed through as an arbitrary floor.
    await GET(req("?minUsd=7"));
    expect(fetchRecentTrades).toHaveBeenLastCalledWith(100, undefined, undefined);
  });

  it("keeps a bad floor from taking the rest of the query down with it", async () => {
    fetchRecentTrades.mockResolvedValue([]);

    // The floor is discarded, but limit and window must survive — an
    // all-or-nothing parse would silently serve 100 rows instead of 500.
    await GET(req("?limit=500&sinceHours=2&minUsd=7"));
    expect(fetchRecentTrades).toHaveBeenLastCalledWith(500, 2, undefined);
  });

  it("passes backend failures through uncached", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      fetchRecentTrades.mockRejectedValueOnce(new Error("indexer down"));
      fetchRecentTrades.mockResolvedValueOnce([]);

      const errored = await GET(req());
      expect(errored.status).toBe(500);
      expect((await errored.json()).error).toBe("Server error");

      // The failure was not cached: the next poll recovers immediately.
      const recovered = await GET(req());
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual([]);
      expect(fetchRecentTrades).toHaveBeenCalledTimes(2);
    } finally {
      quiet.mockRestore();
    }
  });
});

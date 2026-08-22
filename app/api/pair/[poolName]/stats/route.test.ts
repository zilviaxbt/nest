import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/pair/[poolName]/stats/route";
import { fetchUpstream } from "@/lib/http/fetch-upstream";
import { resetMemoryCache } from "@/lib/indexer/cache";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

// The BFF must never reach a live backend from a test.
vi.mock("@/lib/http/fetch-upstream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/http/fetch-upstream")>();
  return { ...actual, fetchUpstream: vi.fn() };
});
const upstream = vi.mocked(fetchUpstream);

/** What the backend answered. */
function upstreamJson(status: number, body: unknown): void {
  upstream.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function req(pool: string): [NextRequest, { params: Promise<{ poolName: string }> }] {
  return [
    new NextRequest(`http://localhost/api/pair/${pool}/stats`),
    { params: Promise.resolve({ poolName: pool }) },
  ];
}

beforeEach(() => {
  upstream.mockReset();
  resetMemoryCache();
  resetMemoryRateLimits();
});

describe("GET /api/pair/[poolName]/stats", () => {
  it("serves repeat polls within the TTL from one upstream fetch", async () => {
    upstreamJson(200, { m5: { buys: 1 } });

    const first = await GET(...req("EGG-WETH"));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ m5: { buys: 1 } });
    expect(first.headers.get("cache-control")).toContain("s-maxage=15");

    const second = await GET(...req("EGG-WETH"));
    expect(await second.json()).toEqual({ m5: { buys: 1 } });
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("caches per pair, not across pairs", async () => {
    upstreamJson(200, { pool: "a" });
    upstreamJson(200, { pool: "b" });

    expect(await (await GET(...req("AAA-WETH"))).json()).toEqual({ pool: "a" });
    expect(await (await GET(...req("BBB-WETH"))).json()).toEqual({ pool: "b" });
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("passes upstream errors through with their status, uncached", async () => {
    upstreamJson(404, { error: "unknown pair" });
    upstreamJson(200, { m5: {} });

    const errored = await GET(...req("EGG-WETH"));
    expect(errored.status).toBe(404);
    expect(await errored.json()).toEqual({ error: "Stats not available" });

    // The failure was not cached: the next poll recovers immediately.
    const recovered = await GET(...req("EGG-WETH"));
    expect(recovered.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});

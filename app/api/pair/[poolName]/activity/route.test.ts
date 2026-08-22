import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/pair/[poolName]/activity/route";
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

function req(
  pool: string,
  search = "",
): [NextRequest, { params: Promise<{ poolName: string }> }] {
  return [
    new NextRequest(`http://localhost/api/pair/${pool}/activity${search}`),
    { params: Promise.resolve({ poolName: pool }) },
  ];
}

beforeEach(() => {
  upstream.mockReset();
  resetMemoryCache();
  resetMemoryRateLimits();
});

describe("GET /api/pair/[poolName]/activity", () => {
  it("caches per (pair, window): repeat polls for each window share one fetch", async () => {
    upstreamJson(200, { windowSec: 3600 });
    upstreamJson(200, { windowSec: 86400 });

    const hour = await GET(...req("EGG-WETH", "?windowSec=3600"));
    expect(hour.status).toBe(200);
    expect(await hour.json()).toEqual({ windowSec: 3600 });
    expect(hour.headers.get("cache-control")).toContain("s-maxage=10");
    expect(String(upstream.mock.calls[0]?.[0])).toContain("windowSec=3600");

    const day = await GET(...req("EGG-WETH"));
    expect(await day.json()).toEqual({ windowSec: 86400 });
    expect(upstream).toHaveBeenCalledTimes(2);

    // Second round of polls: both windows are served from the cache.
    expect(await (await GET(...req("EGG-WETH", "?windowSec=3600"))).json()).toEqual({
      windowSec: 3600,
    });
    expect(await (await GET(...req("EGG-WETH"))).json()).toEqual({ windowSec: 86400 });
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("passes upstream errors through with their status, uncached", async () => {
    upstreamJson(500, { error: "boom" });
    upstreamJson(200, { windowSec: 86400 });

    const errored = await GET(...req("EGG-WETH"));
    expect(errored.status).toBe(500);
    expect(await errored.json()).toEqual({ error: "Activity not available" });

    const recovered = await GET(...req("EGG-WETH"));
    expect(recovered.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});

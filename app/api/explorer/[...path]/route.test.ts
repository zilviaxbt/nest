import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET, POST } from "@/app/api/explorer/[...path]/route";
import { resetMemoryCache } from "@/lib/indexer/cache";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

vi.mock("@/lib/http/client-ip", () => ({ getClientIp: (req: NextRequest) => req.headers.get("x-test-ip") ?? "unknown" }));

// The proxy talks to Nest with the global fetch; stub it so no test can reach
// a live backend.
const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

/** What the backend answered. */
function upstreamJson(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function get(path: string[], search = ""): [NextRequest, { params: Promise<{ path: string[] }> }] {
  return [
    new NextRequest(`http://localhost/api/explorer/${path.join("/")}${search}`),
    { params: Promise.resolve({ path }) },
  ];
}

function post(path: string[], ip = "unknown"): [NextRequest, { params: Promise<{ path: string[] }> }] {
  return [
    new NextRequest(`http://localhost/api/explorer/${path.join("/")}`, { method: "POST", headers: { "x-test-ip": ip } }),
    { params: Promise.resolve({ path }) },
  ];
}

beforeEach(() => {
  fetchMock.mockReset();
  resetMemoryCache();
  resetMemoryRateLimits();
});

describe("GET /api/explorer/[...path]", () => {
  it("serves repeat polls within the TTL from the micro-cache (one upstream fetch)", async () => {
    upstreamJson(200, { status: "ok" });

    const first = await GET(...get(["health"]));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: "ok" });
    expect(first.headers.get("cache-control")).toContain("s-maxage=5");

    const second = await GET(...get(["health"]));
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ status: "ok" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keys the cache on path plus query string", async () => {
    upstreamJson(200, { items: [1] });
    upstreamJson(200, { items: [1, 2] });

    const one = await GET(...get(["transactions"], "?limit=1"));
    const two = await GET(...get(["transactions"], "?limit=2"));
    expect(await one.json()).toEqual({ items: [1] });
    expect(await two.json()).toEqual({ items: [1, 2] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("passes upstream errors through with their status, uncached", async () => {
    upstreamJson(503, { error: "down" });
    upstreamJson(200, { status: "ok" });

    const errored = await GET(...get(["health"]));
    expect(errored.status).toBe(503);
    expect(errored.headers.get("cache-control")).toBeNull();

    // The failure was not cached: the next poll fetches again and recovers.
    const recovered = await GET(...get(["health"]));
    expect(recovered.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects roots outside the allowlist without touching upstream", async () => {
    const res = await GET(...get(["admin"]));
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/explorer/[...path]", () => {
  it("bounds public backfill work globally before contacting the backend", async () => {
    const addr = "0x00000000000000000000000000000000000000aa";
    for (let i = 0; i < 30; i++) {
      upstreamJson(200, { queued: true });
      expect((await POST(...post(["addresses", addr, "backfill"], `client-${i}`))).status).toBe(200);
    }
    const denied = await POST(...post(["addresses", addr, "backfill"], "new-client"));
    expect(denied.status).toBe(429);
    expect(denied.headers.get("retry-after")).toBe("60");
    expect(fetchMock).toHaveBeenCalledTimes(30);
  });

  it("stops one client at its own cap without spending the shared budget", async () => {
    const addr = "0x00000000000000000000000000000000000000aa";
    for (let i = 0; i < 3; i++) {
      upstreamJson(200, { queued: true });
      expect((await POST(...post(["addresses", addr, "backfill"], "busy-client"))).status).toBe(200);
    }
    for (let i = 0; i < 5; i++) {
      expect((await POST(...post(["addresses", addr, "backfill"], "busy-client"))).status).toBe(429);
    }
    // Its refused attempts took nothing from everyone else: 27 more visitors fit.
    for (let i = 0; i < 27; i++) {
      upstreamJson(200, { queued: true });
      expect((await POST(...post(["addresses", addr, "backfill"], `visitor-${i}`))).status).toBe(200);
    }
    expect((await POST(...post(["addresses", addr, "backfill"], "late-visitor"))).status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(30);
  });

  it("never caches the backfill trigger", async () => {
    upstreamJson(200, { queued: true });
    upstreamJson(200, { queued: true });

    const addr = "0x00000000000000000000000000000000000000aa";
    const first = await POST(...post(["addresses", addr, "backfill"]));
    const second = await POST(...post(["addresses", addr, "backfill"]));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

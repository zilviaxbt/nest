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
  /** A distinct valid address per index. */
  const addressN = (i: number) => `0x${(0x1000 + i).toString(16).padStart(40, "0")}`;
  const backfill = (status: string) => ({ backfill: { status, txsFound: 0, blocksTotal: 0, blocksDone: 0 } });
  const backfillPath = (addr: string) => ["addresses", addr, "backfill"];

  it("bounds public backfill work globally before contacting the backend", async () => {
    for (let i = 0; i < 30; i++) {
      upstreamJson(200, backfill("pending"));
      expect((await POST(...post(backfillPath(addressN(i)), `client-${i}`))).status).toBe(200);
    }
    const denied = await POST(...post(backfillPath(addressN(30)), "new-client"));
    expect(denied.status).toBe(429);
    expect(denied.headers.get("retry-after")).toBe("60");
    expect(fetchMock).toHaveBeenCalledTimes(30);
  });

  it("stops one client at its own cap without spending the shared budget", async () => {
    for (let i = 0; i < 3; i++) {
      upstreamJson(200, backfill("pending"));
      expect((await POST(...post(backfillPath(addressN(i)), "busy-client"))).status).toBe(200);
    }
    for (let i = 3; i < 8; i++) {
      expect((await POST(...post(backfillPath(addressN(i)), "busy-client"))).status).toBe(429);
    }
    // Its refused attempts took nothing from everyone else: 27 more visitors fit.
    for (let i = 0; i < 27; i++) {
      upstreamJson(200, backfill("pending"));
      expect((await POST(...post(backfillPath(addressN(100 + i)), `visitor-${i}`))).status).toBe(200);
    }
    expect((await POST(...post(backfillPath(addressN(200)), "late-visitor"))).status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(30);
  });

  it("answers repeat asks for an address admitted this minute with its status, spending no budget", async () => {
    const popular = addressN(0);
    upstreamJson(200, backfill("pending"));
    expect((await POST(...post(backfillPath(popular), "first-viewer"))).status).toBe(200);
    // The status read is micro-cached, so 40 more viewers cost the backend one read.
    upstreamJson(200, backfill("running"));
    for (let i = 0; i < 40; i++) {
      const res = await POST(...post(backfillPath(popular), `viewer-${i}`));
      expect(res.status).toBe(200);
      expect((await res.json()).backfill.status).toBe("running");
    }
    // The shared budget still has room for 29 other addresses.
    for (let i = 1; i < 30; i++) {
      upstreamJson(200, backfill("pending"));
      expect((await POST(...post(backfillPath(addressN(i)), `other-${i}`))).status).toBe(200);
    }
    expect((await POST(...post(backfillPath(addressN(30)), "late"))).status).toBe(429);
    expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(["POST", "GET", ...Array(29).fill("POST")]);
  });

  it("lets an address whose ask was refused compete again instead of answering idle", async () => {
    for (let i = 0; i < 30; i++) {
      upstreamJson(200, backfill("pending"));
      expect((await POST(...post(backfillPath(addressN(i)), `filler-${i}`))).status).toBe(200);
    }
    const refused = addressN(99);
    expect((await POST(...post(backfillPath(refused), "visitor"))).status).toBe(429);
    // Nothing was queued, so the backend reports idle: the page must hear busy, not idle.
    upstreamJson(200, backfill("idle"));
    expect((await POST(...post(backfillPath(refused), "visitor-again"))).status).toBe(429);
  });

  it("refuses a malformed address before spending any budget or reaching the backend", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await POST(...post(backfillPath("x"), `junk-${i}`))).status).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    for (let i = 0; i < 30; i++) {
      upstreamJson(200, backfill("pending"));
      expect((await POST(...post(backfillPath(addressN(i)), `visitor-${i}`))).status).toBe(200);
    }
  });

  it("never caches the backfill trigger", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const addr = addressN(0);
      upstreamJson(200, backfill("pending"));
      expect((await POST(...post(backfillPath(addr)))).status).toBe(200);
      // Once the address's minute is over, a new ask reaches the backend as a POST again.
      vi.setSystemTime(Date.now() + 61_000);
      upstreamJson(200, backfill("pending"));
      expect((await POST(...post(backfillPath(addr)))).status).toBe(200);
      expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(["POST", "POST"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/http/enforce-rate-limit", () => ({ enforceRateLimit: vi.fn(async () => null) }));

const cid = "a".repeat(46);
const request = () => new NextRequest(`http://localhost/api/ipfs/${cid}`);

describe("IPFS image proxy", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllGlobals());

  it("rejects top-level active SVG rather than reflecting it from the application origin", async () => {
    const cancelled = vi.fn();
    const fetcher = vi.fn(async () => new Response(new ReadableStream({ cancel: cancelled }), {
      headers: { "content-type": "image/svg+xml; charset=utf-8" },
    }));
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    expect((await GET(request(), { params: Promise.resolve({ path: [cid, "logo.svg"] }) })).status).toBe(404);
    expect(cancelled).toHaveBeenCalledTimes(3);
  });

  it("rejects traversal segments before contacting a gateway", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    for (const segment of [".", "..", "%2e%2e"]) {
      expect((await GET(request(), { params: Promise.resolve({ path: [cid, segment, "logo.png"] }) })).status).toBe(400);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("caches raster bytes with an enforced sandbox policy", async () => {
    const fetcher = vi.fn(async () => new Response("png-bytes", { headers: { "content-type": "image/png" } }));
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    for (let i = 0; i < 2; i++) {
      const response = await GET(request(), { params: Promise.resolve({ path: [cid] }) });
      expect(await response.text()).toBe("png-bytes");
      expect(response.headers.get("content-security-policy")).toContain("sandbox");
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("bounds distinct in-flight CIDs while preserving per-CID single flight", async () => {
    const releases: Array<(response: Response) => void> = [];
    const fetcher = vi.fn(() => new Promise<Response>((resolve) => releases.push(resolve)));
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    const calls = Array.from({ length: 8 }, (_, i) => GET(request(), {
      params: Promise.resolve({ path: [`${cid}${i}`] }),
    }));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(8));
    const sameCid = GET(request(), { params: Promise.resolve({ path: [`${cid}0`] }) });
    const busy = await GET(request(), { params: Promise.resolve({ path: [`${cid}9`] }) });
    expect(busy.status).toBe(503);
    for (const release of releases) release(new Response("png", { headers: { "content-type": "image/png" } }));
    expect((await Promise.all([...calls, sameCid])).every((response) => response.status === 200)).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(8);
  });
});

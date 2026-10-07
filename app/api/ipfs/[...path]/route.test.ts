import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rateLimit = vi.hoisted(() => vi.fn(async (): Promise<Response | null> => null));
vi.mock("@/lib/http/enforce-rate-limit", () => ({ enforceRateLimit: rateLimit }));

const cid = "a".repeat(46);
const request = () => new NextRequest(`http://localhost/api/ipfs/${cid}`);

/** The policy every answer must carry (see SAFETY_HEADERS in the route). */
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
function expectSandboxed(response: Response) {
  expect(response.headers.get("content-security-policy")).toBe(POLICY);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
}

describe("IPFS image proxy", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllGlobals());

  it("serves SVG logos under a sandboxed, script-free policy on miss and hit", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>';
    const fetcher = vi.fn(async () => new Response(svg, {
      headers: { "content-type": "image/svg+xml; charset=utf-8" },
    }));
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    for (let i = 0; i < 2; i++) {
      const response = await GET(request(), { params: Promise.resolve({ path: [cid, "logo.svg"] }) });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/svg+xml");
      expectSandboxed(response);
      // Inline, not a download: <img> rendering stays exactly as before.
      expect(response.headers.get("content-disposition")).toBeNull();
      expect(await response.text()).toBe(svg);
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    "text/html; charset=utf-8",
    "application/xhtml+xml",
    "application/xml",
    "text/xml",
    "text/plain",
  ])("refuses %s from every gateway and cancels each body", async (type) => {
    const cancelled = vi.fn();
    const fetcher = vi.fn(async () => new Response(new ReadableStream({ cancel: cancelled }), {
      headers: { "content-type": type },
    }));
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    const response = await GET(request(), { params: Promise.resolve({ path: [cid, "logo.svg"] }) });
    expect(response.status).toBe(404);
    expectSandboxed(response);
    expect(fetcher).toHaveBeenCalledTimes(3);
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
      expectSandboxed(response);
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("puts the same policy on error answers, the rate limiter's included", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
    const { GET } = await import("./route");
    const bad = await GET(request(), { params: Promise.resolve({ path: [cid, ".."] }) });
    expect(bad.status).toBe(400);
    expectSandboxed(bad);
    const missing = await GET(request(), { params: Promise.resolve({ path: [cid] }) });
    expect(missing.status).toBe(404);
    expectSandboxed(missing);
    rateLimit.mockResolvedValueOnce(Response.json({ error: "Too many requests" }, { status: 429 }));
    const limited = await GET(request(), { params: Promise.resolve({ path: [cid] }) });
    expect(limited.status).toBe(429);
    expectSandboxed(limited);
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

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

  it("counts a path's bytes once however many requests joined its fetch", async () => {
    // Ten joiners of one ~7MB logo used to add 70MB to the byte count and
    // evict everything, the logo included, so the cache held nothing.
    const body = new Uint8Array(7 * 1024 * 1024);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith(`/${cid}0`)) await gate;
      return new Response(body, { headers: { "content-type": "image/png" } });
    });
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    const joiners = Array.from({ length: 10 }, () => get(GET, `${cid}0`));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    open();
    expect((await Promise.all(joiners)).map((response) => response.status)).toEqual(Array(10).fill(200));
    expect((await get(GET, `${cid}1`)).status).toBe(200);
    // Both ~7MB entries fit in 64MB, so the first is still served from memory.
    expect((await get(GET, `${cid}0`)).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("queues distinct paths beyond eight for a slot, first come first served", async () => {
    const releases: Array<() => void> = [];
    const fetcher = vi.fn((_url: string) => new Promise<Response>((resolve) => {
      releases.push(() => resolve(png()));
    }));
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    const first = Array.from({ length: 8 }, (_, i) => get(GET, `${cid}${i}`));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(8));
    // Joining a path already in flight costs no slot and no fetch.
    const sameCid = get(GET, `${cid}0`);
    const ninth = get(GET, `${cid}8`);
    const tenth = get(GET, `${cid}9`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetcher).toHaveBeenCalledTimes(8);
    releases[0]();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(9));
    expect(fetcher.mock.calls[8][0]).toMatch(new RegExp(`/${cid}8$`));
    releases[1]();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(10));
    expect(fetcher.mock.calls[9][0]).toMatch(new RegExp(`/${cid}9$`));
    for (const release of releases.slice(2)) release();
    const answers = await Promise.all([...first, sameCid, ninth, tenth]);
    expect(answers.map((response) => response.status)).toEqual(Array(11).fill(200));
    expect(fetcher).toHaveBeenCalledTimes(10);
  });

  it("answers 503 no-store only once the wait queue is full, and never remembers it", async () => {
    let held: Array<() => void> | null = [];
    const fetcher = vi.fn(() => new Promise<Response>((resolve) => {
      if (held) held.push(() => resolve(png()));
      else resolve(png());
    }));
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    const running = Array.from({ length: 8 }, (_, i) => get(GET, `${cid}r${i}`));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(8));
    const queued = Array.from({ length: 256 }, (_, i) => get(GET, `${cid}q${i}`));
    const overflow = await get(GET, `${cid}x`);
    expect(overflow.status).toBe(503);
    expect(overflow.headers.get("retry-after")).toBe("1");
    expect(overflow.headers.get("cache-control")).toBe("no-store");
    expectSandboxed(overflow);

    const waiting = held;
    held = null;
    for (const release of waiting) release();
    const answers = await Promise.all([...running, ...queued]);
    expect(answers.every((response) => response.status === 200)).toBe(true);
    // The busy answer was about that moment, not the CID: it is fetched now.
    expect((await get(GET, `${cid}x`)).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(8 + 256 + 1);
  });

  it("answers 503 to a path that waited ten seconds for a slot, then serves it later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const releases: Array<() => void> = [];
      let hold = true;
      const fetcher = vi.fn(() => new Promise<Response>((resolve) => {
        if (hold) releases.push(() => resolve(png()));
        else resolve(png());
      }));
      vi.stubGlobal("fetch", fetcher);
      const { GET } = await import("./route");
      const running = Array.from({ length: 8 }, (_, i) => get(GET, `${cid}${i}`));
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(8));
      const late = get(GET, `${cid}8`);
      await vi.advanceTimersByTimeAsync(10_000);
      const timedOut = await late;
      expect(timedOut.status).toBe(503);
      expect(timedOut.headers.get("cache-control")).toBe("no-store");
      expect(fetcher).toHaveBeenCalledTimes(8);

      hold = false;
      for (const release of releases.splice(0)) release();
      expect((await Promise.all(running)).every((response) => response.status === 200)).toBe(true);
      // The timed-out waiter left the queue rather than swallowing a slot:
      // eight new paths all get one at once.
      hold = true;
      const again = Array.from({ length: 8 }, (_, i) => get(GET, `${cid}b${i}`));
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(16));
      hold = false;
      for (const release of releases.splice(0)) release();
      await Promise.all(again);
      expect((await get(GET, `${cid}8`)).status).toBe(200);
      expect(fetcher).toHaveBeenCalledTimes(17);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows a gateway's redirect onto its own subdomain gateway, by hand", async () => {
    const sub = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.startsWith("https://ipfs.io/")) return new Response(null, { status: 504 });
      if (url.startsWith("https://dweb.link/")) {
        return new Response(null, { status: 301, headers: { location: `https://${sub}.ipfs.dweb.link/logo.png` } });
      }
      if (url === `https://${sub}.ipfs.dweb.link/logo.png`) return png();
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    expect((await get(GET, `${cid}/logo.png`)).status).toBe(200);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      `https://ipfs.io/ipfs/${cid}/logo.png`,
      `https://dweb.link/ipfs/${cid}/logo.png`,
      `https://${sub}.ipfs.dweb.link/logo.png`,
    ]);
    expect(fetcher.mock.calls.every(([, init]) => init?.redirect === "manual")).toBe(true);
  });

  it("follows a same-host relative redirect", async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url === `https://ipfs.io/ipfs/${cid}/dir`) {
        return new Response(null, { status: 301, headers: { location: `/ipfs/${cid}/dir/` } });
      }
      if (url === `https://ipfs.io/ipfs/${cid}/dir/`) return png();
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    expect((await get(GET, `${cid}/dir`)).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1:6379/",
    "https://10.203.77.1/ipfs/x",
    "https://evil.example/logo.png",
    "https://dweb.link.evil.example/logo.png",
    "http://dweb.link/ipfs/x",
    "https://dweb.link:8443/ipfs/x",
    "https://user:secret@dweb.link/ipfs/x",
    "https://k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8.ipns.dweb.link/logo.png",
    "https://a.b.ipfs.dweb.link/logo.png",
  ])("refuses a redirect to %s and moves on to the next gateway", async (location) => {
    const cancelled = vi.fn();
    const fetcher = vi.fn(async (url: string) => {
      if (url.startsWith("https://ipfs.io/")) {
        return new Response(new ReadableStream({ cancel: cancelled }), { status: 302, headers: { location } });
      }
      if (url.startsWith("https://dweb.link/")) return png();
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    expect((await get(GET, cid)).status).toBe(200);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      `https://ipfs.io/ipfs/${cid}`,
      `https://dweb.link/ipfs/${cid}`,
    ]);
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it("gives up on a gateway after three redirects", async () => {
    let hop = 0;
    const fetcher = vi.fn(async (url: string) => {
      if (url.startsWith("https://ipfs.io/")) {
        hop += 1;
        return new Response(null, { status: 307, headers: { location: `/ipfs/${cid}?hop=${hop}` } });
      }
      if (url.startsWith("https://dweb.link/")) return png();
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    expect((await get(GET, cid)).status).toBe(200);
    // The first request plus three followed hops; the fourth redirect is refused.
    expect(fetcher.mock.calls.filter(([url]) => url.startsWith("https://ipfs.io/"))).toHaveLength(4);
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe(`https://dweb.link/ipfs/${cid}`);
  });
});

type Handler = (typeof import("./route"))["GET"];
function get(GET: Handler, path: string) {
  return GET(request(), { params: Promise.resolve({ path: path.split("/") }) });
}
function png() {
  return new Response("png", { headers: { "content-type": "image/png" } });
}

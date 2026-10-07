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
    // A browser opens any +xml type as an XML document, image/ or not.
    "image/vnd.example+xml",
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

  it.each([
    // Kubo/boxo label an extensionless APNG image/apng (older: vnd.mozilla.apng);
    // w3s.link labels HEIC image/heif. Staging's image/* rule served all of these.
    "image/apng",
    "image/vnd.mozilla.apng",
    "image/heic",
    "image/heif",
    "image/jxl",
    "image/tiff",
  ])("serves %s under the same policy", async (type) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bytes", { headers: { "content-type": type } })));
    const { GET } = await import("./route");
    const response = await get(GET, cid);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(type);
    expectSandboxed(response);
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

  it("takes a slot only to read a body: eight paths no gateway can answer do not hold up a ninth", async () => {
    // A CID no gateway can find costs an attacker nothing to ask for, and its
    // three gateways take 3 x 8s to give up. That wait buffers nothing.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const fetcher = vi.fn((url: string, init?: RequestInit) =>
        url.includes(`/${cid}h`) ? untilAborted(init) : Promise.resolve(png()));
      vi.stubGlobal("fetch", fetcher);
      const { GET } = await import("./route");
      const hung = Array.from({ length: 8 }, (_, i) => get(GET, `${cid}h${i}`));
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(8));
      let victim: Response | undefined;
      void get(GET, `${cid}v`).then((response) => { victim = response; });
      await vi.waitFor(() => expect(victim?.status).toBe(200));

      // Each hung path still gives every gateway its own eight seconds.
      await vi.advanceTimersByTimeAsync(25_000);
      expect((await Promise.all(hung)).map((response) => response.status)).toEqual(Array(8).fill(404));
      expect(fetcher).toHaveBeenCalledTimes(8 * 3 + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads a cold page of fifty logos when the one gateway that serves takes four seconds to answer", async () => {
    // Today's mix: ipfs.io and dweb.link refuse server fetches with a 429 in
    // ~110ms, and the gateway that serves can take seconds to its first byte.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const fetcher = vi.fn((url: string) => new Promise<Response>((resolve) => {
        if (url.startsWith("https://w3s.link/")) setTimeout(() => resolve(png()), 4_000);
        else setTimeout(() => resolve(new Response("rate limited", { status: 429 })), 110);
      }));
      vi.stubGlobal("fetch", fetcher);
      const { GET } = await import("./route");
      const statuses: number[] = [];
      const page = Array.from({ length: 50 }, (_, i) =>
        get(GET, `${cid}${i}`).then((response) => { statuses.push(response.status); }));
      await vi.advanceTimersByTimeAsync(4_300);
      expect(statuses).toEqual(Array(50).fill(200));
      await Promise.all(page);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads at most eight bodies at once; the rest wait for a slot, first come first served", async () => {
    const bodies = heldBodies();
    const fetcher = vi.fn(async (url: string) => bodies.respond(url));
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    const first = Array.from({ length: 8 }, (_, i) => get(GET, `${cid}${i}`));
    await vi.waitFor(() => expect(bodies.reads).toHaveLength(8));
    // Joining a path already in flight costs no slot and no fetch.
    const sameCid = get(GET, `${cid}0`);
    const ninth = get(GET, `${cid}8`);
    const tenth = get(GET, `${cid}9`);
    // Their gateways have answered, but their bodies wait unread.
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(10));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(bodies.reads).toHaveLength(8);
    bodies.finish(0);
    await vi.waitFor(() => expect(bodies.reads).toHaveLength(9));
    expect(bodies.reads[8]).toMatch(new RegExp(`/${cid}8$`));
    bodies.finish(1);
    await vi.waitFor(() => expect(bodies.reads).toHaveLength(10));
    expect(bodies.reads[9]).toMatch(new RegExp(`/${cid}9$`));
    bodies.release();
    const answers = await Promise.all([...first, sameCid, ninth, tenth]);
    expect(answers.map((response) => response.status)).toEqual(Array(11).fill(200));
    expect(fetcher).toHaveBeenCalledTimes(10);
  });

  it("answers 503 no-store only once the wait queue is full, and never remembers it", async () => {
    const bodies = heldBodies();
    const fetcher = vi.fn(async (url: string) => bodies.respond(url));
    vi.stubGlobal("fetch", fetcher);
    const { GET } = await import("./route");
    const running = Array.from({ length: 8 }, (_, i) => get(GET, `${cid}r${i}`));
    await vi.waitFor(() => expect(bodies.reads).toHaveLength(8));
    const queued = Array.from({ length: 256 }, (_, i) => get(GET, `${cid}q${i}`));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(8 + 256));
    const overflow = await get(GET, `${cid}x`);
    expect(overflow.status).toBe(503);
    expect(overflow.headers.get("retry-after")).toBe("1");
    expect(overflow.headers.get("cache-control")).toBe("no-store");
    expectSandboxed(overflow);
    // Its gateway's answer was cancelled unread.
    expect(bodies.cancelled).toEqual([`https://ipfs.io/ipfs/${cid}x`]);

    bodies.release();
    const answers = await Promise.all([...running, ...queued]);
    expect(answers.every((response) => response.status === 200)).toBe(true);
    // The busy answer was about that moment, not the CID: it is fetched now.
    expect((await get(GET, `${cid}x`)).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(8 + 256 + 2);
  });

  it("answers 503 to a path that waited ten seconds for a slot, then serves it later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Bodies that never finish, so each read lasts its whole eight seconds,
      // and sixteen of them queue ahead: the slot this path needs is 16s away.
      const bodies = heldBodies();
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => bodies.respond(url, init?.signal));
      vi.stubGlobal("fetch", fetcher);
      const { GET } = await import("./route");
      const ahead = Array.from({ length: 16 }, (_, i) => get(GET, `${cid}${i}`));
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(16));
      const late = get(GET, `${cid}x`);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(17));
      await vi.advanceTimersByTimeAsync(10_000);
      const timedOut = await late;
      expect(timedOut.status).toBe(503);
      expect(timedOut.headers.get("cache-control")).toBe("no-store");
      // The first eight reads ran out at 8s and handed their slots on.
      expect(bodies.reads).toHaveLength(16);
      expect(bodies.cancelled).toEqual([`https://ipfs.io/ipfs/${cid}x`]);

      bodies.release();
      expect((await Promise.all(ahead)).every((response) => response.status === 200)).toBe(true);
      // The timed-out waiter left the queue rather than swallowing a slot:
      // eight new paths all get one at once.
      const again = heldBodies();
      fetcher.mockImplementation(async (url: string) => again.respond(url));
      const more = Array.from({ length: 8 }, (_, i) => get(GET, `${cid}b${i}`));
      await vi.waitFor(() => expect(again.reads).toHaveLength(8));
      again.release();
      await Promise.all(more);
      fetcher.mockImplementation(async () => png());
      expect((await get(GET, `${cid}x`)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a body read eight seconds of its own, then frees its slot", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const bodies = heldBodies();
      const fetcher = vi.fn(async (url: string, init?: RequestInit) =>
        url.includes(`/${cid}w`) ? png() : bodies.respond(url, init?.signal));
      vi.stubGlobal("fetch", fetcher);
      const { GET } = await import("./route");
      const stalled = Array.from({ length: 8 }, (_, i) => get(GET, `${cid}${i}`));
      await vi.waitFor(() => expect(bodies.reads).toHaveLength(8));
      let waiter: Response | undefined;
      void get(GET, `${cid}w`).then((response) => { waiter = response; });
      await vi.advanceTimersByTimeAsync(7_500);
      expect(waiter).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(waiter?.status).toBe(200);
      // The stalled paths go on to their next gateways, and fail there too.
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await Promise.all(stalled)).map((response) => response.status)).toEqual(Array(8).fill(404));
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a path's clock while it waits for a slot", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const busy = heldBodies();
      const fetcher = vi.fn(async (url: string, init?: RequestInit) =>
        url.includes(`/${cid}w`) ? slowPng(2_000, init?.signal) : busy.respond(url, init?.signal));
      vi.stubGlobal("fetch", fetcher);
      const { GET } = await import("./route");
      const ahead = Array.from({ length: 8 }, (_, i) => get(GET, `${cid}${i}`));
      await vi.waitFor(() => expect(busy.reads).toHaveLength(8));
      const waiter = get(GET, `${cid}w`);
      await vi.advanceTimersByTimeAsync(7_000);
      busy.release();
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await waiter).status).toBe(200);
      // Seven seconds in the queue and a two-second body read: the wait did
      // not count against its gateway, so the first one served it.
      expect(fetcher.mock.calls.filter(([url]) => url.includes(`/${cid}w`))).toHaveLength(1);
      expect((await Promise.all(ahead)).every((response) => response.status === 200)).toBe(true);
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
function abortError() {
  return new DOMException("This operation was aborted", "AbortError");
}
/** A gateway that never answers: the fetch fails only when its signal aborts, as undici's does. */
function untilAborted(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
  });
}
/**
 * PNG answers whose bodies arrive only when told to. `reads` lists each body
 * read as it starts, which is when its path holds a slot. Given a signal, a
 * body fails once the signal aborts, as undici's do.
 */
function heldBodies() {
  const reads: string[] = [];
  const cancelled: string[] = [];
  const deliveries: Array<() => void> = [];
  let holding = true;
  const respond = (url: string, signal?: AbortSignal | null) => new Response(new ReadableStream<Uint8Array>({
    pull: (controller) => new Promise<void>((resolve) => {
      let settled = false;
      const settle = (end: () => void) => {
        if (settled) return;
        settled = true;
        end();
        resolve();
      };
      reads.push(url);
      deliveries.push(() => settle(() => {
        controller.enqueue(new TextEncoder().encode("png"));
        controller.close();
      }));
      if (signal?.aborted) settle(() => controller.error(abortError()));
      signal?.addEventListener("abort", () => settle(() => controller.error(abortError())), { once: true });
      if (!holding) deliveries[deliveries.length - 1]();
    }),
    cancel: () => {
      cancelled.push(url);
    },
  }, { highWaterMark: 0 }), { headers: { "content-type": "image/png" } });
  return {
    reads,
    cancelled,
    respond,
    /** Delivers the i-th body read to start. */
    finish: (i: number) => deliveries[i](),
    /** Delivers every body held so far, and every one read from now on at once. */
    release: () => {
      holding = false;
      for (const deliver of deliveries) deliver();
    },
  };
}
/** A PNG whose body takes `ms` to arrive once read, failing if the signal aborts first. */
function slowPng(ms: number, signal?: AbortSignal | null) {
  return new Response(new ReadableStream<Uint8Array>({
    pull: (controller) => new Promise<void>((resolve) => {
      if (signal?.aborted) {
        controller.error(abortError());
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        controller.enqueue(new TextEncoder().encode("png"));
        controller.close();
        resolve();
      }, ms);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        controller.error(abortError());
        resolve();
      }, { once: true });
    }),
  }, { highWaterMark: 0 }), { headers: { "content-type": "image/png" } });
}

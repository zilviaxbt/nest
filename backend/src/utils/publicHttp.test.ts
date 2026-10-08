import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { IncomingMessage, RequestOptions } from "node:http";
import type { LookupFunction } from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:http", () => ({ request: mocks.request }));
vi.mock("node:https", () => ({ request: mocks.request }));

import {
  DEFAULT_USER_AGENT,
  fetchPublicBytes,
  isPublicAddress,
  PublicHttpError,
  publicHttpFailureCounts,
  reportPublicHttpFailures,
} from "./publicHttp";

type Reply = {
  status?: number;
  headers?: Record<string, string>;
  chunks?: Buffer[];
  /** Fail the connection with this errno code instead of answering. */
  error?: string;
  /** Never answer: only the deadline ends the request. */
  hang?: boolean;
};
type FakeRequest = EventEmitter & { end(): void; destroy: ReturnType<typeof vi.fn> };
let replies: Reply[];
let lastResponse: PassThrough;
let requests: FakeRequest[];

beforeEach(() => {
  vi.clearAllMocks();
  replies = [];
  requests = [];
  mocks.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
  mocks.request.mockImplementation((_url: URL, _options: RequestOptions, callback: (res: IncomingMessage) => void) => {
    const reply = replies.shift() ?? {};
    const response = Object.assign(new PassThrough(), { statusCode: reply.status ?? 200, headers: reply.headers ?? {} });
    lastResponse = response;
    const request = new EventEmitter() as FakeRequest;
    request.end = () => {
      if (reply.hang) return;
      queueMicrotask(() => {
        if (reply.error) {
          request.emit("error", Object.assign(new Error(`connect ${reply.error}`), { code: reply.error }));
          return;
        }
        callback(response as unknown as IncomingMessage);
        for (const chunk of reply.chunks ?? [Buffer.from("{}")]) response.write(chunk);
        response.end();
      });
    };
    request.destroy = vi.fn(() => { response.destroy(); });
    requests.push(request);
    return request;
  });
});

const fetchOk = (url: string, extra: Partial<Parameters<typeof fetchPublicBytes>[1]> = {}) =>
  fetchPublicBytes(url, { maxBytes: 10, timeoutMs: 1000, ...extra });

/** The PublicHttpError a fetch rejected with. */
async function refusal(promise: Promise<unknown>): Promise<PublicHttpError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(PublicHttpError);
  return error as PublicHttpError;
}

function optionsOf(call: number): RequestOptions {
  return (mocks.request.mock.calls[call] as [URL, RequestOptions])[1];
}

function pinnedAddress(options: RequestOptions): unknown[] {
  const callback = vi.fn();
  (options.lookup as LookupFunction)("ignored", {}, callback);
  return callback.mock.calls[0];
}

describe("public metadata HTTP", () => {
  it.each([
    "127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "172.16.0.1",
    "192.168.1.1", "0.0.0.0", "224.0.0.1", "::1", "fe80::1", "fd00::1",
    "::ffff:8.8.8.8", "::ffff:127.0.0.1", "2001:db8::1", "2002:7f00:1::1",
  ])("rejects non-public destination %s", (address) => expect(isPublicAddress(address)).toBe(false));

  it("rejects private literals, alternate IPv4 spellings, and mixed DNS answers before opening sockets", async () => {
    for (const url of ["http://127.0.0.1/a", "http://2130706433/a", "http://[::1]/a"]) {
      await expect(fetchPublicBytes(url, { maxBytes: 10, timeoutMs: 1000 })).rejects.toThrow(/public/);
    }
    mocks.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }]);
    await expect(fetchPublicBytes("https://metadata.test/a", { maxBytes: 10, timeoutMs: 1000 })).rejects.toThrow(/public/);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("pins the verified address on the socket while retaining the TLS hostname", async () => {
    await fetchPublicBytes("https://metadata.test/a", { maxBytes: 10, timeoutMs: 1000 });
    const [url, options] = mocks.request.mock.calls[0] as [URL, RequestOptions];
    expect(url.hostname).toBe("metadata.test");
    expect(options.agent).toBe(false);
    const callback = vi.fn();
    (options.lookup as LookupFunction)("metadata.test", {}, callback);
    expect(callback).toHaveBeenCalledWith(null, "8.8.8.8", 4);
    expect(mocks.lookup).toHaveBeenCalledTimes(1);
  });

  it("validates redirect DNS again and refuses a private redirect", async () => {
    replies.push({ status: 302, headers: { location: "https://internal.test/a" } });
    mocks.lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }])
      .mockResolvedValueOnce([{ address: "192.168.1.1", family: 4 }]);
    await expect(fetchPublicBytes("https://metadata.test/a", { maxBytes: 10, timeoutMs: 1000 })).rejects.toThrow(/public/);
    expect(mocks.lookup).toHaveBeenCalledTimes(2);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });

  it("aborts an oversized chunked body and permits an exact-budget document", async () => {
    replies.push({ chunks: [Buffer.alloc(4), Buffer.alloc(4), Buffer.alloc(4)] });
    await expect(fetchPublicBytes("https://metadata.test/a", { maxBytes: 5, timeoutMs: 1000 })).rejects.toThrow(/download limit/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(lastResponse.destroyed).toBe(true);
    replies.push({ chunks: [Buffer.from("hello")] });
    expect((await fetchPublicBytes("https://metadata.test/a", { maxBytes: 5, timeoutMs: 1000 })).body.toString()).toBe("hello");
  });
});

describe("public metadata HTTP: what each refusal says", () => {
  it("allows a public IPv6 literal and pins it without a DNS lookup", async () => {
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
    expect((await fetchOk("https://[2606:4700:4700::1111]/a")).status).toBe(200);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(optionsOf(0).family).toBe(6);
    expect(pinnedAddress(optionsOf(0))).toEqual([null, "2606:4700:4700::1111", 6]);
  });

  it.each([
    ["http://metadata.test:8080/a", "port"],
    ["https://metadata.test:8443/a", "port"],
    ["https://user:secret@metadata.test/a", "url"],
    ["https://user@metadata.test/a", "url"],
    ["ftp://metadata.test/a", "url"],
    ["file:///etc/passwd", "url"],
    ["not a url", "url"],
  ] as const)("refuses %s as %s before any lookup or socket", async (url, reason) => {
    expect((await refusal(fetchOk(url))).reason).toBe(reason);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("gives non-public destinations the destination reason, at the URL the caller passed", async () => {
    const error = await refusal(fetchOk("http://169.254.169.254/latest/meta-data/"));
    expect(error.reason).toBe("destination");
    expect(error.redirects).toBe(0);
  });

  it("records how many redirects were followed before a refusal", async () => {
    replies.push({ status: 302, headers: { location: "http://127.0.0.1:80/admin" } });
    const error = await refusal(fetchOk("https://metadata.test/a"));
    expect(error.reason).toBe("destination");
    expect(error.redirects).toBe(1);
  });

  it("names the URL it was fetching when it refused, the caller's or a redirect's", async () => {
    expect((await refusal(fetchOk("http://169.254.169.254/latest/meta-data/"))).target)
      .toBe("http://169.254.169.254/latest/meta-data/");
    // A gateway's hop onto its own subdomain, which a sinkholing resolver answers privately.
    replies.push({ status: 301, headers: { location: "https://cid.ipfs.gateway.test/logo.json" } });
    mocks.lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }])
      .mockResolvedValueOnce([{ address: "0.0.0.0", family: 4 }]);
    const error = await refusal(fetchOk("https://gateway.test/ipfs/cid/logo.json"));
    expect([error.reason, error.redirects, error.target])
      .toEqual(["destination", 1, "https://cid.ipfs.gateway.test/logo.json"]);
  });

  it("stops after three redirects", async () => {
    for (let i = 1; i <= 4; i++) replies.push({ status: 302, headers: { location: `/hop/${i}` } });
    const error = await refusal(fetchOk("https://metadata.test/a"));
    expect(error.reason).toBe("redirect");
    expect(error.redirects).toBe(3);
    // The first request plus three followed hops.
    expect(mocks.request).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["a missing Location", {}],
    ["an unparseable Location", { location: "http://[not-an-address/a" }],
  ] as const)("treats a redirect with %s as a redirect failure", async (_label, headers) => {
    replies.push({ status: 301, headers });
    expect((await refusal(fetchOk("https://metadata.test/a"))).reason).toBe("redirect");
  });

  it("ends a request that never answers at the deadline", async () => {
    replies.push({ hang: true });
    const started = Date.now();
    expect((await refusal(fetchOk("https://metadata.test/a", { timeoutMs: 40 }))).reason).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(requests[0].destroy).toHaveBeenCalled();
  });

  it("counts DNS time against the same deadline", async () => {
    mocks.lookup.mockReturnValueOnce(new Promise(() => {}));
    expect((await refusal(fetchOk("https://metadata.test/a", { timeoutMs: 40 }))).reason).toBe("timeout");
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("reports a failed lookup as a network failure with its code", async () => {
    mocks.lookup.mockRejectedValueOnce(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }));
    const error = await refusal(fetchOk("https://metadata.test/a"));
    expect(error.reason).toBe("network");
    expect(error.code).toBe("ENOTFOUND");
  });

  it("refuses a ninth concurrent fetch as busy", async () => {
    for (let i = 0; i < 8; i++) replies.push({ hang: true });
    const hung = Array.from({ length: 8 }, () => refusal(fetchOk("https://metadata.test/a", { timeoutMs: 400 })));
    await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(8), { interval: 1 });
    expect((await refusal(fetchOk("https://metadata.test/b"))).reason).toBe("busy");
    expect((await Promise.all(hung)).map((error) => error.reason)).toEqual(Array(8).fill("timeout"));
  });
});

describe("public metadata HTTP: addresses, headers and encoding", () => {
  it.each(["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"])(
    "tries the next checked address after %s",
    async (code) => {
      mocks.lookup.mockResolvedValueOnce([
        { address: "2001:4860:4860::8888", family: 6 },
        { address: "8.8.8.8", family: 4 },
      ]);
      replies.push({ error: code }, { chunks: [Buffer.from("ok")] });
      expect((await fetchOk("https://metadata.test/a")).body.toString()).toBe("ok");
      expect(mocks.request).toHaveBeenCalledTimes(2);
      expect(pinnedAddress(optionsOf(0))).toEqual([null, "2001:4860:4860::8888", 6]);
      expect(pinnedAddress(optionsOf(1))).toEqual([null, "8.8.8.8", 4]);
      expect(optionsOf(1).family).toBe(4);
    },
  );

  it("does not move on for other network failures, nor past the last address", async () => {
    mocks.lookup.mockResolvedValue([
      { address: "8.8.8.8", family: 4 },
      { address: "8.8.4.4", family: 4 },
    ]);
    replies.push({ error: "ECONNRESET" });
    const reset = await refusal(fetchOk("https://metadata.test/a"));
    expect([reset.reason, reset.code]).toEqual(["network", "ECONNRESET"]);
    expect(mocks.request).toHaveBeenCalledTimes(1);

    replies.push({ error: "ECONNREFUSED" }, { error: "ECONNREFUSED" });
    const refused = await refusal(fetchOk("https://metadata.test/a"));
    expect([refused.reason, refused.code]).toEqual(["network", "ECONNREFUSED"]);
    expect(mocks.request).toHaveBeenCalledTimes(3);
  });

  it("sends a default user agent and always asks for an uncompressed body", async () => {
    await fetchOk("https://metadata.test/a");
    expect(optionsOf(0).headers).toEqual({
      "user-agent": DEFAULT_USER_AGENT,
      "accept-encoding": "identity",
    });
  });

  it("lets a caller replace the user agent but never the encoding", async () => {
    await fetchOk("https://metadata.test/a", {
      headers: { "User-Agent": "Custom/1", Accept: "application/json", "Accept-Encoding": "gzip" },
    });
    expect(optionsOf(0).headers).toEqual({
      "user-agent": "Custom/1",
      accept: "application/json",
      "accept-encoding": "identity",
    });
  });

  it.each(["gzip", "x-gzip", "br", "deflate", "zstd", "compress", " GZIP ", "identity, gzip"])(
    "refuses a %s-encoded body instead of decoding it, and counts it",
    async (encoding) => {
      const before = publicHttpFailureCounts().encoding ?? 0;
      replies.push({ headers: { "content-encoding": encoding } });
      expect((await refusal(fetchOk("https://metadata.test/a"))).reason).toBe("encoding");
      expect(publicHttpFailureCounts().encoding).toBe(before + 1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(lastResponse.destroyed).toBe(true);
    },
  );

  it.each(["none", "utf-8", "UTF8", "binary", "x-something-new"])(
    "reads a body labelled %s as it arrives, because that label names no coding",
    async (encoding) => {
      // Servers send these on plain bodies ("none" is a PHP idiom for turning
      // compression off); the fetch this replaced read them, and so do we.
      replies.push({ headers: { "content-encoding": encoding }, chunks: [Buffer.from("plain")] });
      expect((await fetchOk("https://metadata.test/a")).body.toString()).toBe("plain");
    },
  );

  it("accepts an explicit identity encoding, and ignores encoding on a body it skips", async () => {
    replies.push({ headers: { "content-encoding": "identity" }, chunks: [Buffer.from("plain")] });
    expect((await fetchOk("https://metadata.test/a")).body.toString()).toBe("plain");
    replies.push({ headers: { "content-encoding": "gzip", "content-type": "image/png" } });
    const skipped = await fetchOk("https://metadata.test/a", { readBody: () => false });
    expect([skipped.status, skipped.body.length]).toEqual([200, 0]);
  });

  it("counts every failure by reason", async () => {
    const before = publicHttpFailureCounts();
    await refusal(fetchOk("http://10.0.0.1/a"));
    await refusal(fetchOk("http://metadata.test:8080/a"));
    const after = publicHttpFailureCounts();
    expect(after.destination).toBe((before.destination ?? 0) + 1);
    expect(after.port).toBe((before.port ?? 0) + 1);
  });

  it("reports the counts at info once they change, at most hourly", async () => {
    // The default log level is info: debug-only counts would never be seen.
    const info = vi.fn();
    const hour = 3_600_000;
    const start = Date.now();
    await refusal(fetchOk("http://10.0.0.1/a"));
    reportPublicHttpFailures({ info }, start);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenLastCalledWith("Metadata fetch failures since start", {
      fetchFailures: publicHttpFailureCounts(),
    });

    await refusal(fetchOk("http://metadata.test:8080/a"));
    reportPublicHttpFailures({ info }, start + hour - 1);
    expect(info).toHaveBeenCalledTimes(1);
    reportPublicHttpFailures({ info }, start + hour);
    expect(info).toHaveBeenCalledTimes(2);
    expect(info.mock.lastCall?.[1]).toEqual({ fetchFailures: publicHttpFailureCounts() });
    // Nothing new to say: no line, however long it has been.
    reportPublicHttpFailures({ info }, start + 5 * hour);
    expect(info).toHaveBeenCalledTimes(2);
  });
});

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { IncomingMessage, RequestOptions } from "node:http";
import type { LookupFunction } from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:http", () => ({ request: mocks.request }));
vi.mock("node:https", () => ({ request: mocks.request }));

import { fetchPublicBytes, isPublicAddress } from "./publicHttp";

type Reply = { status?: number; headers?: Record<string, string>; chunks?: Buffer[] };
let replies: Reply[];
let lastResponse: PassThrough;

beforeEach(() => {
  vi.clearAllMocks();
  replies = [];
  mocks.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
  mocks.request.mockImplementation((_url: URL, _options: RequestOptions, callback: (res: IncomingMessage) => void) => {
    const reply = replies.shift() ?? {};
    const response = Object.assign(new PassThrough(), { statusCode: reply.status ?? 200, headers: reply.headers ?? {} });
    lastResponse = response;
    return Object.assign(new EventEmitter(), {
      end() {
        queueMicrotask(() => {
          callback(response as unknown as IncomingMessage);
          for (const chunk of reply.chunks ?? [Buffer.from("{}")]) response.write(chunk);
          response.end();
        });
      },
      destroy() { response.destroy(); },
    });
  });
});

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

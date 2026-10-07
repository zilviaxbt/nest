import { FetchRequest, FetchResponse, makeError } from "ethers";
import { describe, expect, it } from "vitest";

import type { ILogger, IMetrics, LogMeta } from "../interfaces";
import { FailoverChainClient, type RpcFailoverStatus } from "./FailoverChainClient";
import { HttpChainClient, isDeterministicRevert } from "./HttpChainClient";

/**
 * The 2026-10-01 leak: a hosted provider rejected requests and the ethers
 * error's message (`info={ "requestUrl": "https://<host>/<key>", ... }`) went
 * through HttpChainClient's retry wrapper into pm2 logs verbatim. These tests
 * throw ethers' own error shapes from the provider seam and inspect everything
 * that escapes.
 */

const KEY = "test-key-0000-not-real";
const HOST = "rpc.example.test";
const KEYED_URL = `https://${HOST}/${KEY}`;
const FALLBACK_KEY = "fallback-key-1111-not-real";
const FALLBACK_URL = `https://fallback.example.test/v2/${FALLBACK_KEY}`;

/** The error ethers' FetchResponse.assertOk throws for an HTTP error status. */
function httpStatusError(url: string, status: number, statusText: string, body: string): Error {
  const response = new FetchResponse(status, statusText, {}, new TextEncoder().encode(body), new FetchRequest(url));
  try {
    response.assertOk();
  } catch (err) {
    return err as Error;
  }
  throw new Error("assertOk did not throw");
}

/** Bodies in which a provider may echo the request URL back, in its own escaping. */
const LEAKY_BODIES: Record<string, (url: string) => string> = {
  plain: (url) => `{"error":"invalid api key for ${url}"}`,
  "json-escaped": (url) => `{"error":"invalid api key for ${url.replace(/\//g, "\\/")}"}`,
  "percent-encoded": (url) => `<a href="/login?next=${encodeURIComponent(url)}">sign in</a>`,
};

interface FakeProvider {
  getBlockNumber(): Promise<number>;
  call(tx: { to: string; data: string }): Promise<string>;
  send(method: string, params: unknown[]): Promise<unknown>;
}

function makeHttpClient(
  url: string,
  provider: Partial<FakeProvider>,
  logger: ILogger,
  opts: { maxRetries?: number; metrics?: IMetrics } = {},
): HttpChainClient {
  const client = new HttpChainClient(
    {
      url,
      chainId: 4663,
      maxRetries: opts.maxRetries ?? 0,
      retryDelayMs: 1,
      rateLimitDelayMs: 1,
      maxRps: 10_000,
      maxConcurrency: 16,
    },
    logger,
    opts.metrics,
  );
  (client as unknown as { provider: Partial<FakeProvider> }).provider = provider;
  return client;
}

class RecordingLogger implements ILogger {
  public readonly level = "debug" as const;
  constructor(public readonly lines: Array<{ message: string; meta?: LogMeta }> = []) {}
  debug(message: string, meta?: LogMeta): void {
    this.lines.push({ message, meta });
  }
  info(message: string, meta?: LogMeta): void {
    this.lines.push({ message, meta });
  }
  warn(message: string, meta?: LogMeta): void {
    this.lines.push({ message, meta });
  }
  error(message: string, meta?: LogMeta): void {
    this.lines.push({ message, meta });
  }
  child(): ILogger {
    return new RecordingLogger(this.lines);
  }
  text(): string {
    return JSON.stringify(this.lines);
  }
}

/** Every way a caller or a logger could render the error, own properties and cause included. */
function everythingVisible(err: unknown): string {
  const e = err as Error & { cause?: unknown };
  const own = Object.getOwnPropertyNames(e).map((name) => {
    const value = (e as unknown as Record<string, unknown>)[name];
    return `${name}=${typeof value === "string" ? value : JSON.stringify(value)}`;
  });
  return [e.message, String(e), e.stack ?? "", JSON.stringify(e), String(e.cause ?? ""), ...own].join("\n");
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

function countingMetrics() {
  const rateLimited: string[] = [];
  const reverts: string[] = [];
  const failures: string[] = [];
  const metrics: IMetrics = {
    recordRpc: (op, ok) => {
      if (!ok) failures.push(op);
    },
    recordRpcRateLimit: (op) => rateLimited.push(op),
    recordRpcRevert: (op) => reverts.push(op),
    recordApiRequest: () => {},
  };
  return { metrics, rateLimited, reverts, failures };
}

describe("HttpChainClient never lets its endpoint URL's key escape", () => {
  for (const [variant, body] of Object.entries(LEAKY_BODIES)) {
    it(`scrubs a provider HTTP error whose body echoes the URL (${variant})`, async () => {
      const raw = httpStatusError(KEYED_URL, 403, "Forbidden", body(KEYED_URL));
      // Precondition: the raw ethers error really does carry the key.
      expect(raw.message).toContain(KEY);

      const client = makeHttpClient(KEYED_URL, { getBlockNumber: () => Promise.reject(raw) }, new RecordingLogger());
      const err = await rejection(client.getBlockNumber());

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(HOST);
      expect((err as Error).message).toContain("403 Forbidden");
      expect((err as { cause?: unknown }).cause).toBeUndefined();
      const visible = everythingVisible(err);
      expect(visible).not.toContain(KEY);
      expect(visible).not.toContain(encodeURIComponent(KEYED_URL));
    });
  }

  it("scrubs a timeout (FetchRequest's TIMEOUT shape, plus the URL in info)", async () => {
    const raw = makeError("timeout", "TIMEOUT", {
      operation: "request.send",
      reason: "timeout",
      request: new FetchRequest(KEYED_URL),
      info: { requestUrl: KEYED_URL },
    });
    expect(raw.message).toContain(KEY);
    const client = makeHttpClient(KEYED_URL, { getBlockNumber: () => Promise.reject(raw) }, new RecordingLogger());
    const err = await rejection(client.getBlockNumber());
    expect((err as Error).message).toMatch(/failed after 1 attempt\(s\): timeout/);
    expect(everythingVisible(err)).not.toContain(KEY);
  });

  it("carries no ethers code but CALL_EXCEPTION, so a provider-layer decode code never reaches Contracts", async () => {
    const shapes = [
      makeError("missing response for request", "BAD_DATA", { value: [], info: { requestUrl: KEYED_URL } }),
      makeError("invalid BytesLike value", "INVALID_ARGUMENT", {
        argument: "value",
        value: null,
        info: { requestUrl: KEYED_URL },
      }),
      makeError("data out-of-bounds", "BUFFER_OVERRUN", { buffer: new Uint8Array(), length: 32, offset: 0 }),
      makeError("overflow", "NUMERIC_FAULT", { fault: "overflow", operation: "toNumber", value: 2n ** 64n }),
      makeError("too many arguments", "UNEXPECTED_ARGUMENT", { count: 2, expectedCount: 1 }),
      makeError("timeout", "TIMEOUT", { operation: "request.send", reason: "timeout" }),
    ];
    for (const raw of shapes) {
      const client = makeHttpClient(KEYED_URL, { call: () => Promise.reject(raw) }, new RecordingLogger());
      const err = await rejection(client.call("0xdead", "0x01"));
      expect((err as { code?: unknown }).code, raw.code).toBeUndefined();
      expect(everythingVisible(err)).not.toContain(KEY);
    }
  });

  it("still detects a 429 on the raw error: cooldown metric per retry, scrubbed final error", async () => {
    const raw = httpStatusError(KEYED_URL, 429, "Too Many Requests", LEAKY_BODIES.plain(KEYED_URL));
    const { metrics, rateLimited } = countingMetrics();
    let calls = 0;
    const client = makeHttpClient(
      KEYED_URL,
      {
        call: () => {
          calls++;
          return Promise.reject(raw);
        },
      },
      new RecordingLogger(),
      { maxRetries: 2, metrics },
    );
    const err = await rejection(client.call("0xdead", "0x01"));
    expect(calls).toBe(3);
    expect(rateLimited).toEqual(["call", "call"]);
    expect((err as Error).message).toMatch(/failed after 3 attempt\(s\)/);
    expect((err as Error).message).toMatch(/429/);
    expect(everythingVisible(err)).not.toContain(KEY);
  });

  it("still fails fast on a revert carrying the URL, and the scrubbed error still reads as a revert", async () => {
    const raw = makeError("execution reverted", "CALL_EXCEPTION", {
      action: "call",
      data: "0x",
      reason: null,
      transaction: { to: "0xdead", data: "0x01" },
      invocation: null,
      revert: null,
      info: { requestUrl: KEYED_URL },
    });
    expect(raw.message).toContain(KEY);
    const { metrics, reverts, failures } = countingMetrics();
    let calls = 0;
    const client = makeHttpClient(
      KEYED_URL,
      {
        call: () => {
          calls++;
          return Promise.reject(raw);
        },
      },
      new RecordingLogger(),
      { maxRetries: 4, metrics },
    );
    const err = await rejection(client.call("0xdead", "0x01"));
    expect(calls).toBe(1);
    expect(reverts).toEqual(["call"]);
    expect(failures).toEqual([]);
    expect(isDeterministicRevert(err)).toBe(true);
    expect((err as { code?: unknown }).code).toBe("CALL_EXCEPTION");
    expect((err as Error).message).toMatch(/failed after 1 attempt\(s\): execution reverted/);
    expect(everythingVisible(err)).not.toContain(KEY);
  });

  it("reports the attempts the head fetch actually made, not the instance budget", async () => {
    const raw = httpStatusError(KEYED_URL, 502, "Bad Gateway", "");
    const client = makeHttpClient(KEYED_URL, { getBlockNumber: () => Promise.reject(raw) }, new RecordingLogger(), {
      maxRetries: 8,
    });
    const err = await rejection(client.getBlockNumber());
    expect((err as Error).message).toMatch(/failed after 2 attempt\(s\)/);
  });

  it("still memoises method-not-found from a raw error that carries the URL, and logs no key", async () => {
    const raw = makeError("could not coalesce error", "UNKNOWN_ERROR", {
      error: { code: -32601, message: "the method eth_getBlockReceipts does not exist/is not available" },
      info: { requestUrl: KEYED_URL },
    });
    const logger = new RecordingLogger();
    let calls = 0;
    const client = makeHttpClient(
      KEYED_URL,
      {
        send: () => {
          calls++;
          return Promise.reject(raw);
        },
      },
      logger,
    );
    expect(await client.getBlockReceipts(1)).toBeNull();
    expect(await client.getBlockReceipts(2)).toBeNull();
    expect(calls).toBe(1);
    expect(logger.text()).toMatch(/eth_getBlockReceipts not supported/);
    expect(logger.text()).not.toContain(KEY);
  });
});

describe("FailoverChainClient over real HttpChainClients", () => {
  it("trips on keyed-URL failures without the key reaching the reason, the status or any log line", async () => {
    const primaryRaw = httpStatusError(KEYED_URL, 403, "Forbidden", LEAKY_BODIES["json-escaped"](KEYED_URL));
    const fallbackRaw = httpStatusError(FALLBACK_URL, 401, "Unauthorized", LEAKY_BODIES.plain(FALLBACK_URL));
    const logger = new RecordingLogger();
    const statuses: RpcFailoverStatus[] = [];

    const primary = makeHttpClient(
      KEYED_URL,
      { call: () => Promise.reject(primaryRaw), getBlockNumber: () => Promise.reject(primaryRaw) },
      logger,
    );
    let fallbackHealthy = true;
    const fallback = makeHttpClient(
      FALLBACK_URL,
      {
        call: () => (fallbackHealthy ? Promise.resolve("0x") : Promise.reject(fallbackRaw)),
        // Its same-chain check before its first use: Robinhood Chain.
        send: (method) => (method === "eth_chainId" ? Promise.resolve("0x1237") : Promise.reject(fallbackRaw)),
      },
      logger,
    );
    const client = new FailoverChainClient(
      primary,
      fallback,
      {
        failureThreshold: 2,
        fallbackFailureThreshold: 1,
        maxHeadLagBlocks: 0,
        expectedChainId: 4663,
        onModeChange: (s) => statuses.push(s),
      },
      logger,
    );

    try {
      expect(await client.call("0xdead", "0x01")).toBe("0x");
      expect(await client.call("0xdead", "0x01")).toBe("0x");
      expect(client.getStatus().mode).toBe("fallback");

      fallbackHealthy = false;
      const fallbackErr = await rejection(client.call("0xdead", "0x01"));
      await client.probePrimary();

      const status = client.getStatus();
      expect(status.lastFailoverReason).toContain(HOST);
      expect(status.lastFailoverReason).toMatch(/^call: RPC "call" failed after 1 attempt\(s\): server response 403/);
      expect(logger.lines.some((l) => l.message === "Primary RPC probe failed")).toBe(true);

      const surfaces = [
        logger.text(),
        JSON.stringify(status),
        JSON.stringify(statuses),
        everythingVisible(fallbackErr),
      ].join("\n");
      expect(logger.lines.some((l) => l.message.startsWith("RPC FALLBACK MODE"))).toBe(true);
      expect(logger.lines.some((l) => l.message.startsWith("Primary RPC call failed"))).toBe(true);
      expect(surfaces).toContain("fallback.example.test");
      expect(surfaces).not.toContain(KEY);
      expect(surfaces).not.toContain(FALLBACK_KEY);
    } finally {
      client.stop();
    }
  });

  it("keeps both keys out of a failed same-chain check, a refused trip and a chain mismatch", async () => {
    const primaryRaw = httpStatusError(KEYED_URL, 403, "Forbidden", LEAKY_BODIES["json-escaped"](KEYED_URL));
    const fallbackRaw = httpStatusError(FALLBACK_URL, 401, "Unauthorized", LEAKY_BODIES.plain(FALLBACK_URL));
    const logger = new RecordingLogger();

    const primary = makeHttpClient(KEYED_URL, { call: () => Promise.reject(primaryRaw) }, logger);
    let chainAnswer: "fail" | "other-chain" = "fail";
    const fallback = makeHttpClient(
      FALLBACK_URL,
      {
        call: () => Promise.resolve("0x"),
        send: () => (chainAnswer === "fail" ? Promise.reject(fallbackRaw) : Promise.resolve("0x1")),
      },
      logger,
    );
    const client = new FailoverChainClient(
      primary,
      fallback,
      { failureThreshold: 1, maxHeadLagBlocks: 0, expectedChainId: 4663 },
      logger,
    );

    try {
      const unverifiedErr = await rejection(client.call("0xdead", "0x01"));
      const unverified = client.getStatus();
      expect(unverified).toMatchObject({ mode: "primary", fallbackChainCheck: "unverified", refusedFailovers: 1 });
      expect(unverified.lastRefusedReason).toMatch(/^call: RPC "call" failed after 1 attempt\(s\): server response 403/);

      chainAnswer = "other-chain";
      const mismatchErr = await rejection(client.call("0xdead", "0x01"));
      const mismatch = client.getStatus();
      expect(mismatch).toMatchObject({ fallbackChainCheck: "mismatch", fallbackChainId: 1, refusedFailovers: 2 });

      expect(logger.lines.some((l) => l.message.startsWith("RPC fallback same-chain check could not read"))).toBe(true);
      expect(logger.lines.some((l) => l.message.startsWith("RPC FAILOVER REFUSED"))).toBe(true);
      expect(logger.lines.some((l) => l.message.startsWith("RPC FALLBACK REFUSED"))).toBe(true);
      const surfaces = [
        logger.text(),
        JSON.stringify(unverified),
        JSON.stringify(mismatch),
        everythingVisible(unverifiedErr),
        everythingVisible(mismatchErr),
      ].join("\n");
      expect(surfaces).toContain(HOST);
      expect(surfaces).toContain("fallback.example.test");
      expect(surfaces).not.toContain(KEY);
      expect(surfaces).not.toContain(FALLBACK_KEY);
    } finally {
      client.stop();
    }
  });
});

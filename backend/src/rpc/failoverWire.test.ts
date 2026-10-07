import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import type { ILogger, IMetrics, LogMeta } from "../interfaces";
import { FailoverChainClient } from "./FailoverChainClient";
import { HttpChainClient } from "./HttpChainClient";

/**
 * The failover guards over real ethers transport against local JSON-RPC
 * servers: the endpoint's own eth_chainId, HTTP 429 as a public RPC sends it,
 * and the breaker's lag trip and same-chain refusal on top. Every URL carries
 * a key, and no surface may repeat it.
 */

const KEY = "wire-key-2222-not-real";
const TOKEN = "0xaaaa000000000000000000000000000000000001";

interface RpcRequest {
  readonly id: unknown;
  readonly method: string;
  readonly params: unknown[];
}

interface Reply {
  readonly status?: number;
  readonly body: string;
}

interface Endpoint {
  readonly url: string;
  /** Every request in arrival order, with its arrival time (ms). */
  readonly seen: Array<{ method: string; at: number }>;
}

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startRpcServer(handler: (req: RpcRequest) => Reply): Promise<Endpoint> {
  const seen: Endpoint["seen"] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const rpc = JSON.parse(raw) as RpcRequest;
      seen.push({ method: rpc.method, at: Date.now() });
      const reply = handler(rpc);
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(reply.body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/${KEY}`, seen };
}

const result = (req: RpcRequest, value: unknown): Reply => ({
  body: JSON.stringify({ jsonrpc: "2.0", id: req.id, result: value }),
});

/** What a rate-limiting gateway in front of a public RPC answers. */
const tooManyRequests = (): Reply => ({
  status: 429,
  body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: 429, message: "Too Many Requests" } }),
});

/** A node: a fixed head and chain id; eth_call fails as a server error when `failCalls`. */
function node(opts: { head: number; chainId: number; failCalls?: boolean }) {
  return (req: RpcRequest): Reply => {
    if (req.method === "eth_chainId") return result(req, `0x${opts.chainId.toString(16)}`);
    if (req.method === "eth_blockNumber") return result(req, `0x${opts.head.toString(16)}`);
    if (req.method === "eth_call" && opts.failCalls) return { status: 500, body: "upstream exploded" };
    return result(req, "0x");
  };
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

function countingMetrics() {
  const rateLimited: string[] = [];
  const metrics: IMetrics = {
    recordRpc: () => {},
    recordRpcRateLimit: (op) => rateLimited.push(op),
    recordApiRequest: () => {},
  };
  return { metrics, rateLimited };
}

/** A rate-limited provider's client: paced, the way Application builds the fallback. */
function pacedClient(url: string, logger: ILogger, opts: { cooldownMs?: number; maxRetries?: number; metrics?: IMetrics } = {}) {
  return new HttpChainClient(
    {
      url,
      chainId: 4663,
      maxRetries: opts.maxRetries ?? 2,
      retryDelayMs: 1,
      rateLimitDelayMs: opts.cooldownMs ?? 50,
      maxRps: 1_000,
      maxConcurrency: 4,
      requestTimeoutMs: 5_000,
    },
    logger,
    opts.metrics,
  );
}

/** The self-hosted node's client: unpaced. */
function nodeClient(url: string, logger: ILogger, metrics?: IMetrics) {
  return new HttpChainClient(
    { url, chainId: 4663, maxRetries: 0, retryDelayMs: 1, maxRps: 0, requestTimeoutMs: 5_000 },
    logger,
    metrics,
  );
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

describe("HttpChainClient over the wire", () => {
  it("getChainId asks the endpoint even though the client runs on a static network", async () => {
    const ep = await startRpcServer((req) => result(req, req.method === "eth_chainId" ? "0x1" : "0x0"));
    const client = pacedClient(ep.url, new RecordingLogger());
    expect((await client.getNetwork()).chainId).toBe(4663); // configured: never asked
    expect(ep.seen).toEqual([]);
    expect(await client.getChainId()).toBe(1); // what the endpoint actually serves
    expect(ep.seen.map((s) => s.method)).toEqual(["eth_chainId"]);
  });

  it("a paced client takes an HTTP 429 itself: one request per refusal, each retry after a longer shared cooldown", async () => {
    let refusals = 2;
    const ep = await startRpcServer((req) => {
      if (refusals > 0) {
        refusals--;
        return tooManyRequests();
      }
      return result(req, "0x2a");
    });
    const { metrics, rateLimited } = countingMetrics();
    const logger = new RecordingLogger();
    const client = pacedClient(ep.url, logger, { cooldownMs: 100, maxRetries: 4, metrics });

    expect(await client.call(TOKEN, "0x")).toBe("0x2a");
    // No retries hidden inside ethers: the endpoint saw exactly one request per attempt.
    expect(ep.seen.map((s) => s.method)).toEqual(["eth_call", "eth_call", "eth_call"]);
    const [a, b, c] = ep.seen.map((s) => s.at);
    expect(b - a).toBeGreaterThanOrEqual(95); // 100ms
    expect(c - b).toBeGreaterThanOrEqual(195); // doubled: 200ms
    expect(rateLimited).toEqual(["call", "call"]);
    expect(logger.lines.some((l) => l.message.startsWith("RPC rate-limited (429)"))).toBe(true);
    expect(logger.lines.some((l) => l.message.startsWith("RPC rate limit cleared"))).toBe(true);
    expect(logger.text()).not.toContain(KEY);
  });

  it("leaves an unpaced client on ethers' own 429 handling (control)", async () => {
    let refusals = 1;
    const ep = await startRpcServer((req) => {
      if (refusals > 0) {
        refusals--;
        return tooManyRequests();
      }
      return result(req, "0x2a");
    });
    const { metrics, rateLimited } = countingMetrics();
    const client = nodeClient(ep.url, new RecordingLogger(), metrics);
    // maxRetries 0, yet it succeeds: ethers retried inside the one attempt, as before.
    expect(await client.call(TOKEN, "0x")).toBe("0x2a");
    expect(ep.seen).toHaveLength(2);
    expect(rateLimited).toEqual([]);
  });
});

describe("FailoverChainClient over the wire", () => {
  it("refuses a fallback on another chain: it serves nothing, and nothing names either key", async () => {
    const primaryEp = await startRpcServer(node({ head: 1_000, chainId: 4663, failCalls: true }));
    const otherChain = await startRpcServer(node({ head: 50_000, chainId: 1 }));
    const logger = new RecordingLogger();
    const client = new FailoverChainClient(
      nodeClient(primaryEp.url, logger),
      pacedClient(otherChain.url, logger),
      { maxHeadLagBlocks: 1_000, failureThreshold: 1, expectedChainId: 4663 },
      logger,
    );
    try {
      await client.start();
      expect(client.getStatus()).toMatchObject({
        mode: "primary",
        fallbackChainCheck: "mismatch",
        fallbackChainId: 1,
        lagTripsTotal: 0,
      });

      const err = await rejection(client.call(TOKEN, "0x"));
      expect((err as Error).message).toMatch(/failed after 1 attempt\(s\): server response 500/);
      expect(client.getStatus()).toMatchObject({ mode: "primary", failoverCount: 0, refusedFailovers: 1 });
      expect(otherChain.seen.map((s) => s.method)).not.toContain("eth_call");

      const surfaces = [logger.text(), JSON.stringify(client.getStatus()), (err as Error).message].join("\n");
      expect(surfaces).not.toContain(KEY);
    } finally {
      client.stop();
    }
  });

  it("against a fallback answering HTTP 429: no trip while refused, a trip on three readable lagging samples, each retry after the cooldown", async () => {
    const primaryEp = await startRpcServer(node({ head: 1_000, chainId: 4663 }));
    let refusals = 2;
    const publicRpc = await startRpcServer((req) => {
      if (req.method === "eth_chainId") return result(req, "0x1237");
      if (refusals > 0) {
        refusals--;
        return tooManyRequests();
      }
      return result(req, "0xc350"); // 50,000
    });
    const logger = new RecordingLogger();
    // The cooldown must outlast ethers' own 250ms cache of a settled request
    // (production's starts at 2,000ms), or a retry replays the cached 429.
    const client = new FailoverChainClient(
      nodeClient(primaryEp.url, logger),
      pacedClient(publicRpc.url, logger, { cooldownMs: 300 }),
      { maxHeadLagBlocks: 1_000, failureThreshold: 1_000, expectedChainId: 4663 },
      logger,
    );
    try {
      await client.probeLag(); // the head read and its retry both refused: not a sample
      expect(client.getStatus()).toMatchObject({ mode: "primary", lagTripsTotal: 0, fallbackHead: undefined });

      await client.probeLag(); // answered after the longer cooldown: lagging sample 1
      await client.probeLag(); // 2
      expect(client.getStatus().mode).toBe("primary");
      await client.probeLag(); // 3
      expect(client.getStatus()).toMatchObject({
        mode: "fallback",
        lagTripsTotal: 1,
        lastFailoverReason: "primary lagging 49000 blocks behind fallback",
        primaryHead: 1_000,
        fallbackHead: 50_000,
      });

      // The public endpoint was never hammered: every head read after a 429
      // waited out a cooldown that doubled while it kept refusing.
      const heads = publicRpc.seen.filter((s) => s.method === "eth_blockNumber").map((s) => s.at);
      expect(heads).toHaveLength(3);
      expect(heads[1] - heads[0]).toBeGreaterThanOrEqual(295); // 300ms
      expect(heads[2] - heads[1]).toBeGreaterThanOrEqual(595); // doubled: 600ms
      expect(logger.text()).not.toContain(KEY);
    } finally {
      client.stop();
    }
  });
});

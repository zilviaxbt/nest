import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { AbiCoder, JsonRpcProvider, Network } from "ethers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Contracts } from "../chain/Contracts";
import type { ILogger, IMetrics, LogMeta } from "../interfaces";
import { PairService } from "../services/PairService";
import { TokenMetadataService } from "../services/TokenMetadataService";
import type { Pair, Token } from "../types";
import { FailoverChainClient } from "./FailoverChainClient";
import { HttpChainClient, isDeterministicRevert, RpcCallError } from "./HttpChainClient";

/**
 * Real ethers transport against a local JSON-RPC server: these replies are
 * shaped like what gateways and proxies actually send, and the error objects
 * are the ones ethers itself builds from them, not hand-made stand-ins.
 */

const KEY = "test-key-0000-not-real";
const USER = "nestuser";
const TOKEN = "0xaaaa000000000000000000000000000000000001";
const POOL = "0xbbbb000000000000000000000000000000000002";
const abi = AbiCoder.defaultAbiCoder();

const SEL = {
  symbol: "0x95d89b41",
  name: "0x06fdde03",
  decimals: "0x313ce567",
  totalSupply: "0x18160ddd",
  token0: "0x0dfe1681",
  token1: "0xd21220a7",
  factory: "0xc45a0155",
  getReserves: "0x0902f1ac",
  slot0: "0x3850c7bd",
  fee: "0xddca3f43",
  balanceOf: "0x70a08231",
  getPair: "0xe6a43905",
  getPool: "0x1698ee82",
} as const;

interface RpcRequest {
  readonly id: unknown;
  readonly method: string;
  readonly params: unknown[];
}

interface Reply {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body: string;
}

type Handler = (req: RpcRequest, headers: IncomingHttpHeaders) => Reply;

const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startRpcServer(handler: Handler): Promise<number> {
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const reply = handler(JSON.parse(raw) as RpcRequest, req.headers);
      res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
      res.end(reply.body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as AddressInfo).port;
}

const result = (req: RpcRequest, value: unknown): Reply => ({
  body: JSON.stringify({ jsonrpc: "2.0", id: req.id, result: value }),
});

/** The usual shape of a gateway-level quota or auth rejection: HTTP 200, id null. */
const gatewayRejection = (): Reply => ({
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32005, message: "daily request limit exceeded" },
  }),
});

const selectorOf = (req: RpcRequest): string => {
  const tx = req.params[0] as { data?: string; input?: string } | undefined;
  return (tx?.data ?? tx?.input ?? "").slice(0, 10);
};

const silentLogger: ILogger = {
  level: "error",
  debug: (_m: string, _meta?: LogMeta) => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};

function clientFor(url: string, opts: { maxRetries?: number; metrics?: IMetrics } = {}): HttpChainClient {
  return new HttpChainClient(
    {
      url,
      chainId: 4663,
      maxRetries: opts.maxRetries ?? 0,
      retryDelayMs: 1,
      rateLimitDelayMs: 1,
      maxRps: 0,
      requestTimeoutMs: 5_000,
    },
    silentLogger,
    opts.metrics,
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

/** A token whose four metadata reads all succeed except the one `failing` selector. */
function tokenServer(failing: string, failure: (req: RpcRequest) => Reply): Handler {
  return (req) => {
    if (req.method !== "eth_call") return result(req, "0x1");
    const sel = selectorOf(req);
    if (sel === failing) return failure(req);
    if (sel === SEL.symbol) return result(req, abi.encode(["string"], ["USDC"]));
    if (sel === SEL.name) return result(req, abi.encode(["string"], ["USD Coin"]));
    if (sel === SEL.decimals) return result(req, abi.encode(["uint8"], [6]));
    if (sel === SEL.totalSupply) return result(req, abi.encode(["uint256"], [1_000_000n]));
    throw new Error(`unexpected selector ${sel}`);
  };
}

describe("a provider-layer failure never reads as a fact about the contract", () => {
  const transportReplies: Record<string, (req: RpcRequest) => Reply> = {
    "HTTP 200 with id:null (ethers BAD_DATA, missing response)": () => gatewayRejection(),
    "result:null for eth_call (ethers INVALID_ARGUMENT, invalid BytesLike)": (req) => result(req, null),
  };

  for (const [shape, reply] of Object.entries(transportReplies)) {
    it(`rejects getTokenMetadata instead of persisting decimals 18: ${shape}`, async () => {
      const port = await startRpcServer(tokenServer(SEL.decimals, reply));
      const contracts = new Contracts(clientFor(`http://127.0.0.1:${port}/${KEY}`));

      const err = await rejection(contracts.getTokenMetadata(TOKEN));
      expect(err).toBeInstanceOf(Error);
      expect((err as { code?: unknown }).code).toBeUndefined();
      expect(isDeterministicRevert(err)).toBe(false);
    });

    it(`rejects getTotalSupply instead of "0": ${shape}`, async () => {
      const port = await startRpcServer(tokenServer(SEL.totalSupply, reply));
      const contracts = new Contracts(clientFor(`http://127.0.0.1:${port}/${KEY}`));
      await expect(contracts.getTotalSupply(TOKEN)).rejects.toThrow();
    });

    it(`rejects symbol instead of an address-based name: ${shape}`, async () => {
      const port = await startRpcServer(tokenServer(SEL.symbol, reply));
      const contracts = new Contracts(clientFor(`http://127.0.0.1:${port}/${KEY}`));
      await expect(contracts.getTokenMetadata(TOKEN)).rejects.toThrow();
    });
  }

  it("does not demote a V2 pool to the V3 path when getReserves hits a gateway rejection", async () => {
    const seen: string[] = [];
    const port = await startRpcServer((req) => {
      const sel = selectorOf(req);
      seen.push(sel);
      if (sel === SEL.token0) return result(req, abi.encode(["address"], [TOKEN]));
      if (sel === SEL.token1) return result(req, abi.encode(["address"], [POOL]));
      if (sel === SEL.factory) return result(req, abi.encode(["address"], [TOKEN]));
      return gatewayRejection();
    });
    const contracts = new Contracts(clientFor(`http://127.0.0.1:${port}/${KEY}`));

    await expect(contracts.getPoolState(POOL)).rejects.toThrow();
    expect(seen).toContain(SEL.getReserves);
    expect(seen).not.toContain(SEL.slot0);
  });

  it('still defaults decimals to 18 when the contract answers "0x" (control)', async () => {
    const port = await startRpcServer(tokenServer(SEL.decimals, (req) => result(req, "0x")));
    const contracts = new Contracts(clientFor(`http://127.0.0.1:${port}/${KEY}`));
    expect(await contracts.getTokenMetadata(TOKEN)).toEqual({
      symbol: "USDC",
      name: "USD Coin",
      decimals: 18,
      totalSupply: "1000000",
    });
  });

  it("still defaults decimals to 18 on a node-reported revert, which keeps its CALL_EXCEPTION code (control)", async () => {
    const revert = (req: RpcRequest): Reply => ({
      body: JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: 3, message: "execution reverted", data: "0x" } }),
    });
    const port = await startRpcServer(tokenServer(SEL.decimals, revert));
    const client = clientFor(`http://127.0.0.1:${port}/${KEY}`);

    const err = await rejection(client.call(TOKEN, SEL.decimals));
    expect((err as { code?: unknown }).code).toBe("CALL_EXCEPTION");
    expect((await new Contracts(client).getTokenMetadata(TOKEN)).decimals).toBe(18);
  });
});

describe("URL userinfo never escapes as the Basic credential Node derives from it", () => {
  it("scrubs base64(user:pass) from ethers' bad-response-data error, which embeds the request headers", async () => {
    const basic = Buffer.from(`${USER}:${KEY}`, "utf8").toString("base64");
    let authorization: string | undefined;
    const port = await startRpcServer((_req, headers) => {
      authorization = headers.authorization;
      return { headers: { "content-encoding": "gzip" }, body: "not gzip at all" };
    });
    const client = clientFor(`http://${USER}:${KEY}@127.0.0.1:${port}/`);

    const err = await rejection(client.getBlockNumber());
    // Precondition: the credential really travelled as this header.
    expect(authorization).toBe(`Basic ${basic}`);
    const message = (err as Error).message;
    expect(message).toMatch(/bad response data/);
    expect(message).toContain("127.0.0.1");
    for (const secret of [KEY, basic, encodeURIComponent(basic)]) {
      expect(message).not.toContain(secret);
      expect(String((err as Error).stack)).not.toContain(secret);
    }
  });
});

/**
 * ethers 6.17 turns ANY JSON-RPC error answer to eth_call into a
 * CALL_EXCEPTION ("missing revert data" when the answer has no data), so a
 * provider quota, an internal error or a node with on-disk state damage read
 * as the contract reverting: no retry, and PairService / TokenMetadataService
 * stored the contract as fake or its metadata as the decimals-18 fallback.
 */

const OTHER = "0xcccc000000000000000000000000000000000003";
const FACTORY = "0xdddd000000000000000000000000000000000004";
const METADATA_SELECTORS: ReadonlySet<string> = new Set([SEL.symbol, SEL.name, SEL.decimals, SEL.totalSupply]);

/** Error(string) revert data, as a contract's require(cond, reason) produces it. */
const revertData = (reason: string): string => `0x08c379a0${abi.encode(["string"], [reason]).slice(2)}`;

type Answer = (req: RpcRequest) => Reply;

const rpcError =
  (error: Record<string, unknown>): Answer =>
  (req) => ({ body: JSON.stringify({ jsonrpc: "2.0", id: req.id, error }) });

const codeThreeRevert = rpcError({ code: 3, message: "execution reverted: nope", data: revertData("nope") });

/** `tokenServer` with no failing selector. */
const healthyToken: Handler = tokenServer("none", (req) => result(req, "0x"));

function countingMetrics() {
  const failures: string[] = [];
  const reverts: string[] = [];
  const rateLimited: string[] = [];
  const metrics: IMetrics = {
    recordRpc: (op, ok) => {
      if (!ok) failures.push(op);
    },
    recordRpcRateLimit: (op) => rateLimited.push(op),
    recordRpcRevert: (op) => reverts.push(op),
    recordApiRequest: () => {},
  };
  return { metrics, failures, reverts, rateLimited };
}

/** The error a bare ethers JsonRpcProvider rejects eth_call with, before any wrapping. */
async function rawEthersCallError(port: number): Promise<unknown> {
  const network = Network.from(4663);
  const provider = new JsonRpcProvider(`http://127.0.0.1:${port}/${KEY}`, network, { staticNetwork: network });
  try {
    return await rejection(provider.call({ to: TOKEN, data: SEL.decimals }));
  } finally {
    provider.destroy();
  }
}

const urlOf = (port: number): string => `http://127.0.0.1:${port}/${KEY}`;

describe("a JSON-RPC error answer to eth_call is a revert only when it says so", () => {
  const transientAnswers: Record<string, Answer> = {
    '-32005 "limit exceeded" (provider quota)': rpcError({ code: -32005, message: "limit exceeded" }),
    "-32005 carrying revert-shaped data": rpcError({
      code: -32005,
      message: "daily request count exceeded",
      data: revertData("nope"),
    }),
    "-32603 internal error": rpcError({ code: -32603, message: "internal error" }),
    '-32000 "header not found"': rpcError({ code: -32000, message: "header not found" }),
    '-32000 "missing trie node" (on-disk state damage)': rpcError({
      code: -32000,
      message: "missing trie node 0xabc (owner 0xdef)",
    }),
    '-32000 "rate limit exceeded" carrying revert-shaped data': rpcError({
      code: -32000,
      message: "rate limit exceeded",
      data: revertData("nope"),
    }),
    "error: null beside a result": (req) => ({
      body: JSON.stringify({ jsonrpc: "2.0", id: req.id, result: abi.encode(["uint8"], [6]), error: null }),
    }),
  };

  for (const [shape, reply] of Object.entries(transientAnswers)) {
    it(`retries, then throws a transient error counted as an RPC error: ${shape}`, async () => {
      let requests = 0;
      const port = await startRpcServer((req) => {
        requests++;
        return reply(req);
      });
      // Precondition: ethers itself labels this answer a revert.
      const raw = await rawEthersCallError(port);
      expect((raw as { code?: unknown }).code).toBe("CALL_EXCEPTION");
      expect(isDeterministicRevert(raw)).toBe(false);

      requests = 0;
      const { metrics, failures, reverts } = countingMetrics();
      const client = clientFor(urlOf(port), { maxRetries: 2, metrics });
      const err = await rejection(client.call(TOKEN, SEL.decimals));

      expect(requests).toBe(3);
      expect((err as { code?: unknown }).code).toBeUndefined();
      expect(isDeterministicRevert(err)).toBe(false);
      // A consumer that only sees the text must not read a revert into it either.
      expect(isDeterministicRevert(new Error((err as Error).message))).toBe(false);
      expect((err as Error).message).toMatch(/failed after 3 attempt\(s\): JSON-RPC error/);
      expect(failures).toEqual(["call"]);
      expect(reverts).toEqual([]);
    });
  }

  it("reads the answer where ethers attaches it for other methods (UNKNOWN_ERROR's error)", async () => {
    const port = await startRpcServer(rpcError({ code: -32603, message: "internal error: execution reverted" }));
    const err = await rejection(clientFor(urlOf(port)).getBlockNumber());
    expect((err as { code?: unknown }).code).toBeUndefined();
    expect(isDeterministicRevert(err)).toBe(false);
    expect((err as Error).message).toMatch(/failed after 1 attempt\(s\): JSON-RPC error -32603: internal error/);
  });

  it("reads an RpcCallError by its code, never by its text", () => {
    const text = 'RPC "call" failed after 3 attempt(s): execution reverted';
    expect(isDeterministicRevert(new RpcCallError(text, undefined))).toBe(false);
    expect(isDeterministicRevert(new RpcCallError(text, "CALL_EXCEPTION"))).toBe(true);
  });

  it("reads a rate limit from the answer's own message and cools down on it", async () => {
    const port = await startRpcServer(rpcError({ code: -32005, message: "rate limit exceeded" }));
    const { metrics, rateLimited } = countingMetrics();
    const err = await rejection(clientFor(urlOf(port), { maxRetries: 2, metrics }).call(TOKEN, SEL.decimals));
    expect(rateLimited).toEqual(["call", "call"]);
    expect((err as Error).message).toMatch(/JSON-RPC error -32005: rate limit exceeded/);
  });

  const revertAnswers: Record<string, Answer> = {
    "code 3 with revert data": codeThreeRevert,
    '-32000 "execution reverted" with no data': rpcError({ code: -32000, message: "execution reverted" }),
    "code 3 whose contract-chosen reason reads like a quota": rpcError({
      code: 3,
      message: "execution reverted: rate limit exceeded",
      data: revertData("rate limit exceeded"),
    }),
  };

  for (const [shape, reply] of Object.entries(revertAnswers)) {
    it(`fails fast as a deterministic revert: ${shape}`, async () => {
      let requests = 0;
      const port = await startRpcServer((req) => {
        requests++;
        return reply(req);
      });
      const { metrics, failures, reverts } = countingMetrics();
      const client = clientFor(urlOf(port), { maxRetries: 4, metrics });
      const err = await rejection(client.call(TOKEN, SEL.decimals));

      expect(requests).toBe(1);
      expect((err as { code?: unknown }).code).toBe("CALL_EXCEPTION");
      expect(isDeterministicRevert(err)).toBe(true);
      expect((err as Error).message).toMatch(/failed after 1 attempt\(s\): (execution reverted|missing revert data)/);
      expect(reverts).toEqual(["call"]);
      expect(failures).toEqual([]);
    });
  }

  it('keeps a "0x" answer decoded by Contracts deterministic: decimals 18 and supply "0", one request each', async () => {
    const seen: string[] = [];
    const port = await startRpcServer((req, headers) => {
      const sel = selectorOf(req);
      seen.push(sel);
      if (sel === SEL.decimals || sel === SEL.totalSupply) return result(req, "0x");
      return healthyToken(req, headers);
    });
    const contracts = new Contracts(clientFor(urlOf(port), { maxRetries: 4 }));
    expect(await contracts.getTokenMetadata(TOKEN)).toEqual({
      symbol: "USDC",
      name: "USD Coin",
      decimals: 18,
      totalSupply: "0",
    });
    expect(seen.filter((s) => s === SEL.decimals)).toHaveLength(1);
    expect(seen.filter((s) => s === SEL.totalSupply)).toHaveLength(1);
  });

  it("lets FailoverChainClient serve a damaged-trie answer from the fallback", async () => {
    const primaryPort = await startRpcServer(
      tokenServer(SEL.decimals, rpcError({ code: -32000, message: "missing trie node 0xabc (owner 0xdef)" })),
    );
    // The fallback's eth_chainId (its same-chain check, before its first use)
    // is counted apart: this test is about the one eth_call it serves.
    let fallbackRequests = 0;
    const fallbackPort = await startRpcServer((req, headers) => {
      if (req.method === "eth_call") fallbackRequests++;
      return healthyToken(req, headers);
    });
    const client = new FailoverChainClient(
      clientFor(urlOf(primaryPort)),
      clientFor(urlOf(fallbackPort)),
      { failureThreshold: 3 },
      silentLogger,
    );
    try {
      const answer = await client.call(TOKEN, SEL.decimals);
      expect(abi.decode(["uint8"], answer)[0]).toBe(6n);
      expect(fallbackRequests).toBe(1);
      expect(client.getStatus().consecutivePrimaryFailures).toBe(1);
      expect(client.getStatus().fallbackChainCheck).toBe("verified");
    } finally {
      client.stop();
    }
  });

  it("lets FailoverChainClient rethrow a code-3 revert without asking the fallback (control)", async () => {
    const primaryPort = await startRpcServer(tokenServer(SEL.decimals, codeThreeRevert));
    let fallbackRequests = 0;
    const fallbackPort = await startRpcServer((req) => {
      fallbackRequests++;
      return codeThreeRevert(req);
    });
    const client = new FailoverChainClient(
      clientFor(urlOf(primaryPort)),
      clientFor(urlOf(fallbackPort)),
      { failureThreshold: 3 },
      silentLogger,
    );
    try {
      const err = await rejection(client.call(TOKEN, SEL.decimals));
      expect(isDeterministicRevert(err)).toBe(true);
      expect(fallbackRequests).toBe(0);
      expect(client.getStatus().consecutivePrimaryFailures).toBe(0);
    } finally {
      client.stop();
    }
  });
});

describe("the negative caches stay empty when the provider, not the contract, failed", () => {
  const T0 = 1_700_000_000_000;

  function clock() {
    let now = T0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    return { advance: (ms: number) => (now += ms) };
  }

  /**
   * A pool registered at FACTORY (getPair / getPool name it). While `failure`
   * is set it answers every read in `failing` with it: by default every read
   * past token0/token1/factory. `v3` makes it a concentrated-liquidity pool
   * (getReserves reverts; slot0, fee and the token balances answer).
   */
  function poolServer(
    state: { failure: Answer | undefined },
    seen: string[],
    opts: { failing?: ReadonlySet<string>; v3?: boolean } = {},
  ): Handler {
    const identity: ReadonlySet<string> = new Set([SEL.token0, SEL.token1, SEL.factory]);
    return (req) => {
      const sel = selectorOf(req);
      seen.push(sel);
      const failing = opts.failing ? opts.failing.has(sel) : !identity.has(sel);
      if (state.failure && failing) return state.failure(req);
      if (sel === SEL.token0) return result(req, abi.encode(["address"], [TOKEN]));
      if (sel === SEL.token1) return result(req, abi.encode(["address"], [OTHER]));
      if (sel === SEL.factory) return result(req, abi.encode(["address"], [FACTORY]));
      if (sel === SEL.getPair || sel === SEL.getPool) return result(req, abi.encode(["address"], [POOL]));
      if (!opts.v3 && sel === SEL.getReserves) {
        return result(req, abi.encode(["uint112", "uint112", "uint32"], [10n, 20n, 1n]));
      }
      if (opts.v3 && sel === SEL.slot0) {
        return result(
          req,
          abi.encode(["uint160", "int24", "uint16", "uint16", "uint16", "uint8", "bool"], [2n ** 96n, 0n, 0n, 0n, 0n, 0n, true]),
        );
      }
      if (opts.v3 && sel === SEL.fee) return result(req, abi.encode(["uint24"], [500n]));
      if (opts.v3 && sel === SEL.balanceOf) return result(req, abi.encode(["uint256"], [5n]));
      return codeThreeRevert(req);
    };
  }

  function pairHarness(port: number) {
    const store = new Map<string, Pair>();
    const service = new PairService(
      {
        get: async (a: string) => store.get(a),
        upsert: async (p: Pair) => {
          store.set(p.address, p);
        },
      } as never,
      { ensure: async () => {} } as never,
      new Contracts(clientFor(urlOf(port), { maxRetries: 1 })),
      silentLogger,
      { trustedFactories: [FACTORY], mode: "observe" },
    );
    return { service, store };
  }

  const quota = rpcError({ code: -32005, message: "limit exceeded" });

  it("PairService cools a pool down when factory() gets a quota answer, instead of storing an empty factory", async () => {
    const { advance } = clock();
    const state: { failure: Answer | undefined } = { failure: quota };
    const seen: string[] = [];
    const port = await startRpcServer(poolServer(state, seen, { failing: new Set([SEL.factory]) }));
    const { service, store } = pairHarness(port);

    expect(await service.ensure(POOL, 100, 1)).toBeUndefined();
    expect(store.size).toBe(0);

    state.failure = undefined;
    advance(31_000);
    const pair = await service.ensure(POOL, 101, 2);
    expect(pair?.factory).toBe(FACTORY);
    expect(store.get(POOL)?.factory).toBe(FACTORY);
  });

  it("PairService cools a V3 pool down when fee() gets a quota answer, instead of storing a null tier", async () => {
    const { advance } = clock();
    const state: { failure: Answer | undefined } = { failure: quota };
    const seen: string[] = [];
    const port = await startRpcServer(poolServer(state, seen, { failing: new Set([SEL.fee]), v3: true }));
    const { service, store } = pairHarness(port);

    expect(await service.ensure(POOL, 100, 1)).toBeUndefined();
    expect(seen).toContain(SEL.fee);
    expect(store.size).toBe(0);

    state.failure = undefined;
    advance(31_000);
    const pair = await service.ensure(POOL, 101, 2);
    expect(pair).toMatchObject({ version: "v3", feeTier: 500, factory: FACTORY });
    // Registered by the fee-keyed getter, asked with the tier the pool reported.
    expect(seen).toContain(SEL.getPool);
  });

  it("PairService cools a pool down on a quota answer instead of marking it not-a-pair, then resolves it", async () => {
    const { advance } = clock();
    const state: { failure: Answer | undefined } = { failure: rpcError({ code: -32005, message: "limit exceeded" }) };
    const seen: string[] = [];
    const port = await startRpcServer(poolServer(state, seen));
    const { service, store } = pairHarness(port);

    expect(await service.ensure(POOL, 100, 1)).toBeUndefined();
    expect(seen).not.toContain(SEL.slot0);
    expect(store.size).toBe(0);

    state.failure = undefined; // the quota window resets
    advance(31_000); // past PairService's first transient cooldown
    const pair = await service.ensure(POOL, 101, 2);
    expect(pair?.version).toBe("v2");
    expect(store.get(POOL)?.reserve0).toBe("10");
  });

  it("PairService still marks a pool whose getReserves and slot0 both revert as not-a-pair (control)", async () => {
    const { advance } = clock();
    const state: { failure: Answer | undefined } = { failure: codeThreeRevert };
    const seen: string[] = [];
    const port = await startRpcServer(poolServer(state, seen));
    const { service, store } = pairHarness(port);

    expect(await service.ensure(POOL, 100, 1)).toBeUndefined();
    expect(seen).toContain(SEL.slot0);

    state.failure = undefined;
    advance(24 * 60 * 60_000);
    expect(await service.ensure(POOL, 101, 2)).toBeUndefined();
    // Permanent: resolution (which always starts at token0) never ran again.
    expect(seen.filter((s) => s === SEL.token0)).toHaveLength(1);
    expect(store.size).toBe(0);
  });

  /** Token reads from `tokenServer`; the cosmetic logo() read reverts. */
  async function metadataHarness(handler: Handler) {
    const port = await startRpcServer((req, headers) =>
      req.method === "eth_call" && !METADATA_SELECTORS.has(selectorOf(req)) ? codeThreeRevert(req) : handler(req, headers),
    );
    const store = new Map<string, Token>();
    const service = new TokenMetadataService(
      {
        get: async (a: string) => store.get(a),
        upsert: async (t: Token) => {
          store.set(t.address, t);
        },
      } as never,
      new Contracts(clientFor(urlOf(port), { maxRetries: 1 })),
      null,
      silentLogger,
    );
    return { service, store };
  }

  it("TokenMetadataService persists nothing when decimals() hits a quota answer", async () => {
    clock();
    const { service, store } = await metadataHarness(
      tokenServer(SEL.decimals, rpcError({ code: -32005, message: "limit exceeded" })),
    );
    const token = await service.ensure(TOKEN, 100);
    expect(token.decimals).toBe(18); // the in-memory fallback this sighting indexes with
    expect(store.size).toBe(0);
  });

  it("TokenMetadataService persists nothing when decimals() hits missing trie nodes", async () => {
    clock();
    const { service, store } = await metadataHarness(
      tokenServer(SEL.decimals, rpcError({ code: -32000, message: "missing trie node 0xabc (owner 0xdef)" })),
    );
    await service.ensure(TOKEN, 100);
    expect(store.size).toBe(0);
  });

  it("TokenMetadataService persists the decimals-18 fallback when decimals() really reverts (control)", async () => {
    clock();
    const { service, store } = await metadataHarness(tokenServer(SEL.decimals, codeThreeRevert));
    await service.ensure(TOKEN, 100);
    expect(store.get(TOKEN)).toMatchObject({ symbol: "USDC", decimals: 18, totalSupply: "1000000" });
  });
});

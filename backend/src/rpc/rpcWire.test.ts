import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { AbiCoder } from "ethers";
import { afterEach, describe, expect, it } from "vitest";

import { Contracts } from "../chain/Contracts";
import type { ILogger, LogMeta } from "../interfaces";
import { HttpChainClient, isDeterministicRevert } from "./HttpChainClient";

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

function clientFor(url: string): HttpChainClient {
  return new HttpChainClient(
    { url, chainId: 4663, maxRetries: 0, retryDelayMs: 1, rateLimitDelayMs: 1, maxRps: 0, requestTimeoutMs: 5_000 },
    silentLogger,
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

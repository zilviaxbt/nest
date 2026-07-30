import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Request } from "express";

import type { IChainClient, ILogger, ITokenRepository } from "../interfaces";
import type { AppConfig, Token } from "../types";
import { DexscreenerLogoService } from "../services/DexscreenerLogoService";
import { LogoEnrichmentService } from "../services/LogoEnrichmentService";
import { makeEnv, NoopLogger } from "../test/kit";
import { ApiServer, clientIp, corsOriginAllowed } from "./ApiServer";
import type { AnalyticsService, PairDTO, TokenDTO } from "./AnalyticsService";

const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C = "0xcccccccccccccccccccccccccccccccccccccccc";
const D = "0xdddddddddddddddddddddddddddddddddddddddd";
const WETH = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const MISSING = "0xffffffffffffffffffffffffffffffffffffffff";

/** Wraps a real repository so a test can count the reads a helper performs. */
function countingTokens(inner: ITokenRepository) {
  const calls = { get: 0, getMany: 0, addresses: 0 };
  const proxy: ITokenRepository = {
    ...inner,
    get: (address) => {
      calls.get += 1;
      return inner.get(address);
    },
    getMany: (addresses) => {
      calls.getMany += 1;
      calls.addresses += addresses.length;
      return inner.getMany(addresses);
    },
  };
  return { proxy, calls };
}

function token(address: string, logoUrl: string | null): Token {
  return {
    address,
    symbol: address.slice(2, 6).toUpperCase(),
    name: `Token ${address.slice(2, 6)}`,
    decimals: 18,
    totalSupply: "1000",
    firstSeenBlock: 1,
    logoUrl,
  };
}

function tokenDto(address: string, logoUrl: string | null): TokenDTO {
  return { address, symbol: "SYM", name: "Name", decimals: 18, logoUrl };
}

function pairDto(base: TokenDTO, quote: TokenDTO): PairDTO {
  return {
    address: `0x${base.address.slice(2, 6)}${quote.address.slice(2, 6)}`,
    factory: "0x0000000000000000000000000000000000000001",
    createdBlock: 1,
    version: "v2",
    feeTier: 3000,
    base,
    quote,
    reserveBase: 1,
    reserveQuote: 2,
    priceNative: null,
    priceUsd: null,
    marketCapUsd: null,
    liquidityUsd: null,
    liquidityNative: null,
    volume24hUsd: 0,
    volume24hNative: 0,
    txns24h: 0,
    priceChange24h: null,
    lastTs: 0,
  };
}

/**
 * The per-row logo pass this file replaced. Kept as the reference implementation
 * the batched helpers are diffed against — the DTO bytes must not move.
 */
async function refreshLogosPerRow(
  logos: LogoEnrichmentService,
  dtos: Array<{ address: string; logoUrl: string | null }>,
): Promise<void> {
  for (const d of dtos) {
    d.logoUrl = (await logos.logoUrl(d.address)) ?? d.logoUrl;
  }
}

async function refreshLogosPerRowOnPairs(
  logos: LogoEnrichmentService,
  dtos: PairDTO[],
): Promise<void> {
  for (const d of dtos) {
    d.base.logoUrl = (await logos.logoUrl(d.base.address)) ?? d.base.logoUrl;
    d.quote.logoUrl = (await logos.logoUrl(d.quote.address)) ?? d.quote.logoUrl;
  }
}

interface LogoHelpers {
  refreshLogosFromDb(dtos: Array<{ address: string; logoUrl: string | null }>): Promise<void>;
  refreshLogosOnPairs(dtos: PairDTO[]): Promise<void>;
}

function fakeRequest(headers: Record<string, string | string[]>, remoteAddress?: string): Request {
  return { headers, socket: { remoteAddress } } as unknown as Request;
}

async function makeServer(logoEnrichment: LogoEnrichmentService, logger: ILogger) {
  const config = { port: 0, apiRateLimitRpm: 0, chainId: 4663 } as unknown as AppConfig;
  const client = { getBlockNumber: async () => 1 } as unknown as IChainClient;
  return new ApiServer(config, {} as AnalyticsService, logoEnrichment, client, logger);
}

describe("ApiServer logo batching", () => {
  let env: ReturnType<typeof makeEnv>;
  let counting: ReturnType<typeof countingTokens>;
  let logos: LogoEnrichmentService;
  let helpers: LogoHelpers;

  beforeEach(async () => {
    env = makeEnv();
    // Every logo shape the DB can hold: a URL, checked-but-none (""), unchecked
    // (null), whitespace-only, plus an address with no row at all (MISSING).
    await env.repos.tokens.upsert(token(A, "https://cdn/a.png"));
    await env.repos.tokens.upsert(token(B, ""));
    await env.repos.tokens.upsert(token(C, null));
    await env.repos.tokens.upsert(token(D, "   "));
    await env.repos.tokens.upsert(token(WETH, "https://cdn/weth.png"));

    counting = countingTokens(env.repos.tokens);
    const logger = new NoopLogger();
    logos = new LogoEnrichmentService(
      counting.proxy,
      new DexscreenerLogoService("robinhood", false, logger),
      logger,
    );
    helpers = (await makeServer(logos, logger)) as unknown as LogoHelpers;
  });

  afterEach(() => {
    env.db.close();
  });

  it("logoUrls agrees with logoUrl for every stored logo shape", async () => {
    const addresses = [A, B, C, D, WETH, MISSING, A.toUpperCase()];
    const batch = await logos.logoUrls(addresses);
    for (const addr of addresses) {
      expect(batch.get(addr.toLowerCase()) ?? null).toEqual(await logos.logoUrl(addr));
    }
  });

  it("refreshLogosFromDb produces the same DTOs as the per-row pass, in one read", async () => {
    const build = (): Array<{ address: string; logoUrl: string | null }> => [
      { address: A, logoUrl: null },
      { address: A, logoUrl: "https://stale/a.png" },
      { address: A.toUpperCase(), logoUrl: null },
      { address: B, logoUrl: "https://dto/b.png" },
      { address: C, logoUrl: "https://dto/c.png" },
      { address: D, logoUrl: null },
      { address: MISSING, logoUrl: "https://dto/missing.png" },
    ];

    const expected = build();
    await refreshLogosPerRow(logos, expected);
    counting.calls.get = 0;

    const actual = build();
    await helpers.refreshLogosFromDb(actual);

    expect(actual).toEqual(expected);
    expect(counting.calls.getMany).toBe(1);
    expect(counting.calls.get).toBe(0);
    // 7 DTOs, 5 distinct addresses once case-folded.
    expect(counting.calls.addresses).toBe(5);
  });

  it("refreshLogosOnPairs produces the same DTOs as the per-row pass, in one read", async () => {
    const build = (): PairDTO[] => [
      pairDto(tokenDto(A, null), tokenDto(WETH, null)),
      pairDto(tokenDto(B, "https://dto/b.png"), tokenDto(WETH, "https://dto/weth.png")),
      pairDto(tokenDto(C, null), tokenDto(WETH, null)),
      pairDto(tokenDto(MISSING, null), tokenDto(D, "https://dto/d.png")),
    ];

    const expected = build();
    await refreshLogosPerRowOnPairs(logos, expected);
    counting.calls.get = 0;
    counting.calls.getMany = 0;
    counting.calls.addresses = 0;

    const actual = build();
    await helpers.refreshLogosOnPairs(actual);

    expect(actual).toEqual(expected);
    expect(counting.calls.getMany).toBe(1);
    expect(counting.calls.get).toBe(0);
    // 8 token slots across 4 pairs, 6 distinct addresses (WETH shared 3×).
    expect(counting.calls.addresses).toBe(6);
  });

  it("reads nothing for an empty response", async () => {
    await helpers.refreshLogosFromDb([]);
    await helpers.refreshLogosOnPairs([]);
    expect(counting.calls.getMany).toBe(0);
    expect(counting.calls.get).toBe(0);
  });
});

describe("clientIp forwarded-header trust", () => {
  const headers = {
    "cf-connecting-ip": "3.3.3.3",
    "x-real-ip": "2.2.2.2",
    "x-forwarded-for": "9.9.9.9, 1.1.1.1",
  };

  it("believes nothing but the socket when mode is none", () => {
    expect(clientIp(fakeRequest(headers, "10.0.0.1"), { mode: "none", hops: 1 })).toBe("10.0.0.1");
  });

  it("reads only the named header", () => {
    expect(clientIp(fakeRequest(headers, "10.0.0.1"), { mode: "cloudflare", hops: 1 })).toBe("3.3.3.3");
    expect(clientIp(fakeRequest(headers, "10.0.0.1"), { mode: "x-real-ip", hops: 1 })).toBe("2.2.2.2");
  });

  it("takes the rightmost x-forwarded-for hop our own proxy appended", () => {
    const req = fakeRequest({ "x-forwarded-for": "9.9.9.9, 1.1.1.1" }, "10.0.0.1");
    expect(clientIp(req, { mode: "x-forwarded-for", hops: 1 })).toBe("1.1.1.1");
    expect(clientIp(req, { mode: "x-forwarded-for", hops: 2 })).toBe("9.9.9.9");
    // Fewer entries than trusted hops — never index past the client-supplied end.
    expect(clientIp(req, { mode: "x-forwarded-for", hops: 5 })).toBe("9.9.9.9");
  });

  it("falls back to the socket peer when the trusted header is absent", () => {
    expect(clientIp(fakeRequest({}, "10.0.0.1"), { mode: "all", hops: 1 })).toBe("10.0.0.1");
    expect(clientIp(fakeRequest({}, undefined), { mode: "all", hops: 1 })).toBe("unknown");
  });

  it("prefers cf-connecting-ip, then x-real-ip, then x-forwarded-for in all mode", () => {
    expect(clientIp(fakeRequest(headers, "10.0.0.1"), { mode: "all", hops: 1 })).toBe("3.3.3.3");
    const noCf = { "x-real-ip": "2.2.2.2", "x-forwarded-for": "9.9.9.9, 1.1.1.1" };
    expect(clientIp(fakeRequest(noCf, "10.0.0.1"), { mode: "all", hops: 1 })).toBe("2.2.2.2");
    const xffOnly = { "x-forwarded-for": "9.9.9.9, 1.1.1.1" };
    expect(clientIp(fakeRequest(xffOnly, "10.0.0.1"), { mode: "all", hops: 1 })).toBe("1.1.1.1");
  });

  it("rejects a TRUST_PROXY_HEADERS value it cannot honour", async () => {
    const logger = new NoopLogger();
    const logos = new LogoEnrichmentService(
      {} as ITokenRepository,
      new DexscreenerLogoService("robinhood", false, logger),
      logger,
    );
    process.env.TRUST_PROXY_HEADERS = "yes-please";
    try {
      await expect(makeServer(logos, logger)).rejects.toThrow(/TRUST_PROXY_HEADERS/);
    } finally {
      delete process.env.TRUST_PROXY_HEADERS;
    }
  });
});

describe("corsOriginAllowed", () => {
  it("allows any localhost port by default", () => {
    const policy = { any: false, origins: [] };
    expect(corsOriginAllowed("http://localhost:3000", policy)).toBe(true);
    expect(corsOriginAllowed("http://127.0.0.1:4000", policy)).toBe(true);
    expect(corsOriginAllowed("https://localhost", policy)).toBe(true);
    expect(corsOriginAllowed("https://nest.example", policy)).toBe(false);
    // Not a localhost origin, however much it looks like one.
    expect(corsOriginAllowed("https://localhost.evil.example", policy)).toBe(false);
  });

  it("allows exactly the configured origins, and nothing else", () => {
    const policy = { any: false, origins: ["https://nest.example"] };
    expect(corsOriginAllowed("https://nest.example", policy)).toBe(true);
    expect(corsOriginAllowed("https://NEST.example", policy)).toBe(true);
    expect(corsOriginAllowed("http://nest.example", policy)).toBe(false);
    expect(corsOriginAllowed("http://localhost:3000", policy)).toBe(false);
  });

  it("allows everything when configured with *", () => {
    expect(corsOriginAllowed("https://anything.example", { any: true, origins: [] })).toBe(true);
  });
});

describe("ApiServer CORS responses", () => {
  let env: ReturnType<typeof makeEnv>;
  let server: ApiServer;
  let base: string;

  async function boot(): Promise<void> {
    env = makeEnv();
    const logger = new NoopLogger();
    const logos = new LogoEnrichmentService(
      env.repos.tokens,
      new DexscreenerLogoService("robinhood", false, logger),
      logger,
    );
    server = await makeServer(logos, logger);
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    base = `http://127.0.0.1:${address.port}/api/health`;
  }

  afterEach(async () => {
    delete process.env.API_CORS_ORIGINS;
    await server.stop();
    env.db.close();
  });

  it("serves server-to-server callers that send no Origin, without CORS headers", async () => {
    await boot();
    const res = await fetch(base);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(await res.json()).toMatchObject({ status: "ok" });
  });

  it("echoes an allowed origin and withholds the header from everyone else", async () => {
    process.env.API_CORS_ORIGINS = "https://nest.example";
    await boot();

    const allowed = await fetch(base, { headers: { origin: "https://nest.example" } });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://nest.example");
    expect(allowed.headers.get("vary")).toContain("Origin");

    const denied = await fetch(base, { headers: { origin: "https://evil.example" } });
    // The request still runs — only the browser's read of the response is blocked.
    expect(denied.status).toBe(200);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("allows localhost with no configuration, and answers preflight", async () => {
    await boot();
    const res = await fetch(base, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:3000", "access-control-request-method": "GET" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET,HEAD,POST,OPTIONS");
  });

  it("restores allow-all when configured with *", async () => {
    process.env.API_CORS_ORIGINS = "*";
    await boot();
    const res = await fetch(base, { headers: { origin: "https://anything.example" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});

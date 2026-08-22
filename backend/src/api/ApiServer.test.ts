import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Request } from "express";

import type { IChainClient, ILogger, ITokenRepository } from "../interfaces";
import type { AppConfig, Token } from "../types";
import { DexscreenerLogoService } from "../services/DexscreenerLogoService";
import { LogoEnrichmentService } from "../services/LogoEnrichmentService";
import { makeEnv, NoopLogger } from "../test/kit";
import type { ExplorerService } from "../services/ExplorerService";
import { apiAuthAllowed, ApiServer, clientIp, corsOriginAllowed } from "./ApiServer";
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

async function makeServer(
  logoEnrichment: LogoEnrichmentService,
  logger: ILogger,
  analytics: AnalyticsService = {} as AnalyticsService,
  explorer?: ExplorerService,
) {
  const config = { port: 0, apiRateLimitRpm: 0, chainId: 4663 } as unknown as AppConfig;
  const client = { getBlockNumber: async () => 1 } as unknown as IChainClient;
  return new ApiServer(config, analytics, logoEnrichment, client, logger, undefined, undefined, explorer);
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

/** The header the gate reads — same convention as the ops server's x-nest-ops-token. */
const AUTH_HEADER = "x-nest-api-token";
/** 32 chars, comfortably over the 16-character floor the loader enforces. */
const TOKEN = "s3cret-nest-api-token-0123456789";
/**
 * Same byte length as TOKEN, different bytes. The comparison is constant-time —
 * `timingSafeEqual` behind a length check — so this is the input that separates
 * it from a length-only compare, which every shorter wrong token would still
 * catch.
 */
const WRONG_SAME_LENGTH = "s3cret-nest-api-token-9876543210";

describe("apiAuthAllowed", () => {
  /** The gate switched on, no exemptions. */
  const gated = { token: TOKEN, allowLoopback: false };
  /** A caller from off-host, so nothing is exempt by accident. */
  const REMOTE = "203.0.113.7";

  it("lets every caller through when no token is configured", () => {
    const open = { token: undefined, allowLoopback: false };
    expect(apiAuthAllowed(fakeRequest({}, REMOTE), open)).toBe(true);
    expect(apiAuthAllowed(fakeRequest({}, undefined), open)).toBe(true);
    // A caller that volunteers some token is not thereby held to it.
    expect(apiAuthAllowed(fakeRequest({ [AUTH_HEADER]: "whatever" }, REMOTE), open)).toBe(true);
  });

  it("rejects a caller that presents no usable token", () => {
    expect(apiAuthAllowed(fakeRequest({}, REMOTE), gated)).toBe(false);
    expect(apiAuthAllowed(fakeRequest({ [AUTH_HEADER]: "" }, REMOTE), gated)).toBe(false);
    expect(apiAuthAllowed(fakeRequest({ [AUTH_HEADER]: "   " }, REMOTE), gated)).toBe(false);
    // The secret rides in its own header; a bearer token is not read.
    expect(apiAuthAllowed(fakeRequest({ authorization: `Bearer ${TOKEN}` }, REMOTE), gated)).toBe(false);
  });

  it("rejects a wrong token, including one of exactly the right length", () => {
    expect(apiAuthAllowed(fakeRequest({ [AUTH_HEADER]: "wrong" }, REMOTE), gated)).toBe(false);
    // The case a length-only comparison would wave through.
    expect(WRONG_SAME_LENGTH).toHaveLength(TOKEN.length);
    expect(WRONG_SAME_LENGTH).not.toBe(TOKEN);
    expect(apiAuthAllowed(fakeRequest({ [AUTH_HEADER]: WRONG_SAME_LENGTH }, REMOTE), gated)).toBe(false);
    // Same length again, one byte apart, and that byte the very last one.
    const lastByteOff = `${TOKEN.slice(0, -1)}0`;
    expect(lastByteOff).not.toBe(TOKEN);
    expect(apiAuthAllowed(fakeRequest({ [AUTH_HEADER]: lastByteOff }, REMOTE), gated)).toBe(false);
    // A correct prefix is still not the token.
    expect(apiAuthAllowed(fakeRequest({ [AUTH_HEADER]: TOKEN.slice(0, 16) }, REMOTE), gated)).toBe(false);
    expect(apiAuthAllowed(fakeRequest({ [AUTH_HEADER]: `${TOKEN}x` }, REMOTE), gated)).toBe(false);
  });

  it("accepts the configured token", () => {
    expect(apiAuthAllowed(fakeRequest({ [AUTH_HEADER]: TOKEN }, REMOTE), gated)).toBe(true);
    // Trimmed, so a stray newline out of an env file does not lock the caller out.
    expect(apiAuthAllowed(fakeRequest({ [AUTH_HEADER]: ` ${TOKEN}\n` }, REMOTE), gated)).toBe(true);
    // Node hands a repeated header over as an array; the first value is read.
    expect(apiAuthAllowed(fakeRequest({ [AUTH_HEADER]: [TOKEN, "junk"] }, REMOTE), gated)).toBe(true);
  });

  it("exempts a loopback socket peer only when the exemption is switched on", () => {
    const exempt = { token: TOKEN, allowLoopback: true };
    for (const peer of ["127.0.0.1", "127.0.0.5", "::1", "::ffff:127.0.0.1"]) {
      expect(apiAuthAllowed(fakeRequest({}, peer), exempt)).toBe(true);
      // Same peer, exemption off: the token is still required.
      expect(apiAuthAllowed(fakeRequest({}, peer), gated)).toBe(false);
    }
    // Not loopback, however much it reads like it.
    for (const peer of ["203.0.113.7", "::ffff:10.0.0.1", "127.0.0.1.example.com", "0127.0.0.1", undefined]) {
      expect(apiAuthAllowed(fakeRequest({}, peer), exempt)).toBe(false);
    }
  });

  it("never grants the loopback exemption from a forwarded header", () => {
    const exempt = { token: TOKEN, allowLoopback: true };
    // Everything a remote caller can set for itself, all of it claiming to be local.
    const forged = {
      "x-forwarded-for": "127.0.0.1",
      "x-real-ip": "127.0.0.1",
      "cf-connecting-ip": "::1",
      forwarded: "for=127.0.0.1",
      host: "localhost:4000",
    };
    expect(apiAuthAllowed(fakeRequest(forged, REMOTE), exempt)).toBe(false);
    expect(apiAuthAllowed(fakeRequest(forged, "10.0.0.9"), exempt)).toBe(false);
    // The exemption is an addition, not a replacement: the token still works off-host.
    expect(apiAuthAllowed(fakeRequest({ ...forged, [AUTH_HEADER]: TOKEN }, REMOTE), exempt)).toBe(true);
    // ...and a forged header does not rescue a wrong token either.
    expect(apiAuthAllowed(fakeRequest({ ...forged, [AUTH_HEADER]: WRONG_SAME_LENGTH }, REMOTE), exempt)).toBe(false);
  });

  it("refuses to start when API_AUTH_TOKEN is too short to be a secret", async () => {
    const logger = new NoopLogger();
    const logos = new LogoEnrichmentService(
      {} as ITokenRepository,
      new DexscreenerLogoService("robinhood", false, logger),
      logger,
    );
    // 15 characters — one under the floor. A guessable secret only looks shut.
    process.env.API_AUTH_TOKEN = "123456789012345";
    try {
      await expect(makeServer(logos, logger)).rejects.toThrow(/API_AUTH_TOKEN/);
      // Exactly the floor is fine, so the check is a minimum and not an off-by-one.
      process.env.API_AUTH_TOKEN = "1234567890123456";
      await expect(makeServer(logos, logger)).resolves.toBeInstanceOf(ApiServer);
    } finally {
      delete process.env.API_AUTH_TOKEN;
    }
  });
});

describe("ApiServer auth gate responses", () => {
  let env: ReturnType<typeof makeEnv> | undefined;
  let server: ApiServer | undefined;
  let base: string;

  /** Boots a real server on an ephemeral port; env must be set before this runs. */
  async function boot(): Promise<void> {
    env = makeEnv();
    const logger = new NoopLogger();
    const logos = new LogoEnrichmentService(
      env.repos.tokens,
      new DexscreenerLogoService("robinhood", false, logger),
      logger,
    );
    // GET /api/stats stands in for "any gated route" — the cheapest one that
    // answers 200 without a populated database.
    const analytics = {
      stats: async () => ({ tokens: 0, pairs: 0, swaps: 0, lastProcessedBlock: null, nativeUsd: null }),
    } as unknown as AnalyticsService;
    // Mounted so the /api/explorer/* checks below distinguish 401 from 200,
    // rather than from the 404 an unmounted router would give either way.
    const explorer = {
      health: async () => ({ ok: true }),
      listBlocks: async () => [],
    } as unknown as ExplorerService;
    server = await makeServer(logos, logger, analytics, explorer);
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    base = `http://127.0.0.1:${address.port}`;
  }

  afterEach(async () => {
    delete process.env.API_AUTH_TOKEN;
    delete process.env.API_AUTH_ALLOW_LOOPBACK;
    await server?.stop();
    server = undefined;
    env?.db.close();
    env = undefined;
  });

  it("leaves everything open when no token is configured", async () => {
    await boot();
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
    expect((await fetch(`${base}/api/stats`)).status).toBe(200);
    expect((await fetch(`${base}/api/explorer/blocks`)).status).toBe(200);
  });

  it("keeps /api/health open to an unauthenticated liveness probe, trailing slash or not", async () => {
    process.env.API_AUTH_TOKEN = TOKEN;
    await boot();
    for (const path of ["/api/health", "/api/health/"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "ok" });
    }
    // Exactly that path, not a prefix of it.
    expect((await fetch(`${base}/api/healthz`)).status).toBe(401);
    expect((await fetch(`${base}/api/health/secrets`)).status).toBe(401);
  });

  it("401s every other route, including /api/explorer/*, without a token", async () => {
    process.env.API_AUTH_TOKEN = TOKEN;
    await boot();

    const res = await fetch(`${base}/api/stats`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });

    expect((await fetch(`${base}/api/tokens?limit=1`)).status).toBe(401);
    // The explorer router is mounted and answers these 200 when the gate is off.
    expect((await fetch(`${base}/api/explorer/blocks`)).status).toBe(401);
    // Its own /health is a different path from the exempt one, and stays gated.
    expect((await fetch(`${base}/api/explorer/health`)).status).toBe(401);
    // Writes too, not just reads.
    const post = await fetch(`${base}/api/tokens/candle-closes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tokens: [] }),
    });
    expect(post.status).toBe(401);
  });

  it("401s a wrong token, including one the same length as the real one", async () => {
    process.env.API_AUTH_TOKEN = TOKEN;
    await boot();
    for (const bad of ["", "wrong", TOKEN.slice(0, 16), WRONG_SAME_LENGTH, `${TOKEN}x`]) {
      const res = await fetch(`${base}/api/stats`, { headers: { [AUTH_HEADER]: bad } });
      expect(res.status).toBe(401);
    }
  });

  it("serves the API to a caller holding the token", async () => {
    process.env.API_AUTH_TOKEN = TOKEN;
    await boot();
    const res = await fetch(`${base}/api/stats`, { headers: { [AUTH_HEADER]: TOKEN } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tokens: 0, chainId: 4663 });
    // The same requests that 401'd above now reach their handlers.
    expect((await fetch(`${base}/api/explorer/blocks`, { headers: { [AUTH_HEADER]: TOKEN } })).status).toBe(200);
    expect((await fetch(`${base}/api/explorer/health`, { headers: { [AUTH_HEADER]: TOKEN } })).status).toBe(200);
  });

  it("answers a CORS preflight before the gate, since a browser cannot sign one", async () => {
    process.env.API_AUTH_TOKEN = TOKEN;
    await boot();
    const res = await fetch(`${base}/api/stats`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:3000",
        "access-control-request-method": "GET",
        "access-control-request-headers": AUTH_HEADER,
      },
    });
    expect(res.status).toBe(204);
  });

  it("exempts the loopback socket peer when API_AUTH_ALLOW_LOOPBACK is on", async () => {
    process.env.API_AUTH_TOKEN = TOKEN;
    process.env.API_AUTH_ALLOW_LOOPBACK = "true";
    await boot();
    // This request really does arrive over loopback, so no token is needed.
    expect((await fetch(`${base}/api/stats`)).status).toBe(200);
    expect((await fetch(`${base}/api/explorer/blocks`)).status).toBe(200);
    // A remote caller forging a loopback header is covered by the apiAuthAllowed
    // tests above — a test client cannot dial in from a non-loopback socket.
  });

  it("treats API_AUTH_ALLOW_LOOPBACK=false as off rather than merely set", async () => {
    process.env.API_AUTH_TOKEN = TOKEN;
    process.env.API_AUTH_ALLOW_LOOPBACK = "false";
    await boot();
    const res = await fetch(`${base}/api/stats`, { headers: { "x-forwarded-for": "127.0.0.1" } });
    expect(res.status).toBe(401);
    expect((await fetch(`${base}/api/stats`, { headers: { [AUTH_HEADER]: TOKEN } })).status).toBe(200);
  });
});

describe("ApiServer /launches cache", () => {
  let env: ReturnType<typeof makeEnv> | undefined;
  let server: ApiServer | undefined;
  let base: string;
  let launchCalls: number[];

  /** Boots a real server whose analytics.launches records each build's limit. */
  async function boot(): Promise<void> {
    env = makeEnv();
    const logger = new NoopLogger();
    const logos = new LogoEnrichmentService(
      env.repos.tokens,
      new DexscreenerLogoService("robinhood", false, logger),
      logger,
    );
    launchCalls = [];
    const analytics = {
      launches: async (limit: number) => {
        launchCalls.push(limit);
        // Yield a tick so concurrent cold requests genuinely overlap — the
        // exact window the single-flight must collapse.
        await new Promise((resolve) => setImmediate(resolve));
        return [];
      },
    } as unknown as AnalyticsService;
    server = await makeServer(logos, logger, analytics);
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    base = `http://127.0.0.1:${address.port}`;
  }

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    env?.db.close();
    env = undefined;
  });

  it("serves repeat polls within the TTL from cache — one enrichment build, not one per request", async () => {
    await boot();
    // The launches build is ~4-5 sequential point reads per row against the
    // same Postgres the indexer writes to; polling tabs must share one build
    // per TTL instead of each paying for their own.
    expect((await fetch(`${base}/api/launches`)).status).toBe(200);
    expect((await fetch(`${base}/api/launches`)).status).toBe(200);
    expect(launchCalls).toEqual([60]);
  });

  it("collapses concurrent cold requests into one in-flight build", async () => {
    await boot();
    const [a, b] = await Promise.all([fetch(`${base}/api/launches`), fetch(`${base}/api/launches`)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(launchCalls).toEqual([60]);
  });

  it("caches per limit — a different ?limit is its own entry, not a stale hit", async () => {
    await boot();
    await fetch(`${base}/api/launches`);
    await fetch(`${base}/api/launches?limit=5`);
    expect(launchCalls).toEqual([60, 5]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Request, Response } from "express";

import { API_RATE_LIMIT_AUTHED_RPM_DEFAULT } from "../config/env";
import type { IChainClient, ILogger, ITokenRepository, LogMeta } from "../interfaces";
import type { AppConfig, Token } from "../types";
import { DexscreenerLogoService } from "../services/DexscreenerLogoService";
import { LogoEnrichmentService } from "../services/LogoEnrichmentService";
import { keepAliveLoad, makeEnv, NoopLogger, RecordingLogger as LevelLogger, settlesWithin } from "../test/kit";
import type { ExplorerService } from "../services/ExplorerService";
import {
  apiAuthAllowed,
  ApiServer,
  clientIp,
  corsOriginAllowed,
  normalizeListedTokenSort,
  presentsApiToken,
  rateLimitMode,
} from "./ApiServer";
import type { AnalyticsService, ListedTokenDTO, PairDTO, TokenDTO } from "./AnalyticsService";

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
  overrides: Partial<Pick<AppConfig, "apiRateLimitRpm" | "apiRateLimitAuthedRpm">> = {},
) {
  const config = {
    port: 0,
    apiRateLimitRpm: 0,
    apiRateLimitAuthedRpm: 0,
    chainId: 4663,
    ...overrides,
  } as unknown as AppConfig;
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

/** Records info and warn lines so a test can read what the server logged. */
class RecordingLogger extends NoopLogger {
  public readonly lines: Array<{ level: "info" | "warn"; message: string; meta?: LogMeta }> = [];
  override info(message: string, meta?: LogMeta): void {
    this.lines.push({ level: "info", message, meta });
  }
  override warn(message: string, meta?: LogMeta): void {
    this.lines.push({ level: "warn", message, meta });
  }
  warnings() {
    return this.lines.filter((l) => l.level === "warn");
  }
}

/** Boots a real server on an ephemeral port; tests set API_AUTH_* env before calling. */
async function bootServer(
  analytics: AnalyticsService,
  overrides: Partial<Pick<AppConfig, "apiRateLimitRpm" | "apiRateLimitAuthedRpm">> = {},
  explorer?: ExplorerService,
) {
  const env = makeEnv();
  // Logos for the pair-cache tests: A has one in the DB, WETH too.
  await env.repos.tokens.upsert(token(A, "https://cdn/a.png"));
  await env.repos.tokens.upsert(token(WETH, "https://cdn/weth.png"));
  const logger = new RecordingLogger();
  const logos = new LogoEnrichmentService(
    env.repos.tokens,
    new DexscreenerLogoService("robinhood", false, logger),
    logger,
  );
  const server = await makeServer(logos, logger, analytics, explorer, overrides);
  await server.start();
  const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
  return {
    env,
    server,
    logger,
    base: `http://127.0.0.1:${address.port}`,
    async close() {
      await server.stop();
      env.db.close();
    },
  };
}

/**
 * Moves every `Date.now()` reader forward by `offset` ms while real time keeps
 * flowing underneath, so an HTTP-level test can step past a cache TTL.
 */
function shiftClock() {
  const realNow = Date.now;
  let offset = 0;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
  return (ms: number) => {
    offset += ms;
  };
}

describe("presentsApiToken", () => {
  const gated = { token: TOKEN, allowLoopback: false };
  const REMOTE = "203.0.113.7";

  it("is true only for the configured token, through the same constant-time compare as the gate", () => {
    expect(presentsApiToken(fakeRequest({ [AUTH_HEADER]: TOKEN }, REMOTE), gated)).toBe(true);
    expect(presentsApiToken(fakeRequest({ [AUTH_HEADER]: ` ${TOKEN}\n` }, REMOTE), gated)).toBe(true);
    for (const bad of ["", "   ", "wrong", WRONG_SAME_LENGTH, `${TOKEN}x`]) {
      expect(presentsApiToken(fakeRequest({ [AUTH_HEADER]: bad }, REMOTE), gated)).toBe(false);
    }
    expect(presentsApiToken(fakeRequest({}, REMOTE), gated)).toBe(false);
  });

  it("is false whenever no token is configured, though the open gate lets everyone in", () => {
    const open = { token: undefined, allowLoopback: false };
    const req = fakeRequest({ [AUTH_HEADER]: TOKEN }, REMOTE);
    expect(apiAuthAllowed(req, open)).toBe(true);
    expect(presentsApiToken(req, open)).toBe(false);
  });

  it("grants nothing for the loopback exemption — only the token counts", () => {
    const exempt = { token: TOKEN, allowLoopback: true };
    const local = fakeRequest({}, "127.0.0.1");
    expect(apiAuthAllowed(local, exempt)).toBe(true);
    expect(presentsApiToken(local, exempt)).toBe(false);
  });
});

describe("rateLimitMode", () => {
  it("names each mode without needing the secret", () => {
    expect(rateLimitMode(120, 6000, true)).toBe("120/min per IP; token callers 6000/min per socket peer");
    expect(rateLimitMode(120, 0, true)).toBe("120/min per IP; token callers uncapped");
    expect(rateLimitMode(120, 6000, false)).toBe("120/min per IP; no API_AUTH_TOKEN, so no caller is exempt");
    expect(rateLimitMode(0, 0, true)).toBe("off; token callers uncapped");
  });
});

describe("ApiServer rate limit and the API token", () => {
  let booted: Awaited<ReturnType<typeof bootServer>> | undefined;
  const analytics = {
    stats: async () => ({ tokens: 0, pairs: 0, swaps: 0, lastProcessedBlock: null, nativeUsd: null }),
  } as unknown as AnalyticsService;

  afterEach(async () => {
    delete process.env.API_AUTH_TOKEN;
    delete process.env.API_AUTH_ALLOW_LOOPBACK;
    await booted?.close();
    booted = undefined;
  });

  async function statuses(path: string, n: number, headers: Record<string, string> = {}): Promise<number[]> {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push((await fetch(`${booted!.base}${path}`, { headers })).status);
    return out;
  }

  it("keeps token-bearing callers out of the shared per-IP bucket; everyone else is limited as before", async () => {
    process.env.API_AUTH_TOKEN = TOKEN;
    booted = await bootServer(analytics, {
      apiRateLimitRpm: 2,
      apiRateLimitAuthedRpm: API_RATE_LIMIT_AUTHED_RPM_DEFAULT,
    });
    // Unauthenticated traffic from this address exhausts its bucket...
    expect(await statuses("/api/health", 3)).toEqual([200, 200, 429]);
    // ...while the BFF, on the very same address, is not throttled with it.
    expect(await statuses("/api/stats", 6, { [AUTH_HEADER]: TOKEN })).toEqual([200, 200, 200, 200, 200, 200]);
    // A wrong token is counted, not exempted — the limiter answers before the gate.
    expect(await statuses("/api/stats", 1, { [AUTH_HEADER]: WRONG_SAME_LENGTH })).toEqual([429]);
    expect(await statuses("/api/health", 1)).toEqual([429]);
  });

  it("caps token-bearing callers on their own budget when API_RATE_LIMIT_AUTHED_RPM is set", async () => {
    process.env.API_AUTH_TOKEN = TOKEN;
    booted = await bootServer(analytics, { apiRateLimitRpm: 2, apiRateLimitAuthedRpm: 3 });
    expect(await statuses("/api/stats", 4, { [AUTH_HEADER]: TOKEN })).toEqual([200, 200, 200, 429]);
    const limited = await fetch(`${booted.base}/api/stats`, { headers: { [AUTH_HEADER]: TOKEN } });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    // The unauthenticated bucket is separate and still untouched.
    expect(await statuses("/api/health", 3)).toEqual([200, 200, 429]);
  });

  it("exempts nobody when API_AUTH_TOKEN is unset, whatever header a caller sends", async () => {
    booted = await bootServer(analytics, { apiRateLimitRpm: 2, apiRateLimitAuthedRpm: 0 });
    expect(await statuses("/api/stats", 3, { [AUTH_HEADER]: TOKEN })).toEqual([200, 200, 429]);
  });

  it("does not exempt a caller let in only by the loopback exemption", async () => {
    process.env.API_AUTH_TOKEN = TOKEN;
    process.env.API_AUTH_ALLOW_LOOPBACK = "true";
    booted = await bootServer(analytics, { apiRateLimitRpm: 2 });
    expect(await statuses("/api/stats", 3)).toEqual([200, 200, 429]);
  });

  it("keys token callers on the socket peer, so a forged forwarded header cannot spend their budget", async () => {
    // Production trusts forwarded headers (TRUST_PROXY_HEADERS unset = all),
    // so a caller WITHOUT the token can name any unauthenticated bucket key it
    // likes. These two spell the old token-holder key for this test's peer
    // (::ffff:127.0.0.1 or 127.0.0.1, truncated) — they once landed in it.
    process.env.API_AUTH_TOKEN = TOKEN;
    booted = await bootServer(analytics, { apiRateLimitRpm: 1000, apiRateLimitAuthedRpm: 3 });
    for (const forged of ["token|127.0.0.1", "token|::ffff:127.0.0.1"]) {
      expect(await statuses("/api/stats", 4, { "cf-connecting-ip": forged })).toEqual([401, 401, 401, 401]);
    }
    // The token caller's whole budget is still there.
    expect(await statuses("/api/stats", 4, { [AUTH_HEADER]: TOKEN })).toEqual([200, 200, 200, 429]);
  });

  it("logs the active mode once at boot, and never the secret", async () => {
    process.env.API_AUTH_TOKEN = TOKEN;
    booted = await bootServer(analytics, {
      apiRateLimitRpm: 120,
      apiRateLimitAuthedRpm: API_RATE_LIMIT_AUTHED_RPM_DEFAULT,
    });
    const listening = booted.logger.lines.filter((l) => l.message === "REST API listening");
    expect(listening).toHaveLength(1);
    expect(listening[0].meta?.rateLimit).toBe("120/min per IP; token callers 6000/min per socket peer");
    expect(JSON.stringify(booted.logger.lines)).not.toContain(TOKEN);
  });
});

/** The private seam: each call builds a fresh limiter with its own buckets and minute report. */
type LimiterSeam = { rateLimiter(): (req: Request, res: Response, next: () => void) => void };

/**
 * Drives a fresh rate-limit middleware directly — thousands of requests
 * without thousands of sockets. Each call answers 200 when the request was
 * let through, else the status the limiter set.
 */
function directLimiter(server: ApiServer) {
  const middleware = (server as unknown as LimiterSeam).rateLimiter();
  return (headers: Record<string, string>, remoteAddress: string): number => {
    let status = 0;
    let passed = false;
    const res = {
      setHeader: () => res,
      status: (code: number) => {
        status = code;
        return res;
      },
      json: () => res,
    };
    middleware(fakeRequest(headers, remoteAddress), res as unknown as Response, () => {
      passed = true;
    });
    return passed ? 200 : status;
  };
}

describe("ApiServer rate limiter, driven directly", () => {
  /** The droplet's WireGuard address, as the backend's socket sees it. */
  const BFF = "10.8.0.2";
  const OUTSIDER = "203.0.113.77";
  let logger: RecordingLogger;

  async function limiterWith(
    overrides: Partial<Pick<AppConfig, "apiRateLimitRpm" | "apiRateLimitAuthedRpm">>,
  ) {
    logger = new RecordingLogger();
    const logos = new LogoEnrichmentService(
      {} as ITokenRepository,
      new DexscreenerLogoService("robinhood", false, logger),
      logger,
    );
    return directLimiter(await makeServer(logos, logger, undefined, undefined, overrides));
  }

  const times = <T>(n: number, fn: () => T): T[] => Array.from({ length: n }, fn);

  beforeEach(() => {
    process.env.API_AUTH_TOKEN = TOKEN;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.API_AUTH_TOKEN;
  });

  it("holds token callers to the default ceiling", async () => {
    const send = await limiterWith({ apiRateLimitRpm: 120, apiRateLimitAuthedRpm: API_RATE_LIMIT_AUTHED_RPM_DEFAULT });
    const results = times(API_RATE_LIMIT_AUTHED_RPM_DEFAULT + 1, () => send({ [AUTH_HEADER]: TOKEN }, BFF));
    expect(results.filter((s) => s === 200)).toHaveLength(API_RATE_LIMIT_AUTHED_RPM_DEFAULT);
    expect(results[API_RATE_LIMIT_AUTHED_RPM_DEFAULT]).toBe(429);
  });

  it("uncaps token callers only when API_RATE_LIMIT_AUTHED_RPM is explicitly 0", async () => {
    const send = await limiterWith({ apiRateLimitRpm: 2, apiRateLimitAuthedRpm: 0 });
    const results = times(2 * API_RATE_LIMIT_AUTHED_RPM_DEFAULT, () => send({ [AUTH_HEADER]: TOKEN }, BFF));
    expect(results.every((s) => s === 200)).toBe(true);
    // Unauthenticated callers keep their cap all the same.
    expect(times(3, () => send({}, BFF))).toEqual([200, 200, 429]);
  });

  it("keeps a forged forwarded header out of the token callers' buckets at the BFF's real address", async () => {
    const send = await limiterWith({ apiRateLimitRpm: 1000, apiRateLimitAuthedRpm: 3 });
    // Spelled as the token-holder key for the BFF's peer once was.
    times(10, () => send({ "cf-connecting-ip": `token|${BFF}` }, OUTSIDER));
    expect(times(4, () => send({ [AUTH_HEADER]: TOKEN }, BFF))).toEqual([200, 200, 200, 429]);
  });

  it("reports each class's 429s once a minute, without the token or a full address", async () => {
    vi.useFakeTimers();
    const send = await limiterWith({ apiRateLimitRpm: 1, apiRateLimitAuthedRpm: 2 });
    expect(times(4, () => send({}, OUTSIDER))).toEqual([200, 429, 429, 429]);
    expect(times(4, () => send({ [AUTH_HEADER]: TOKEN }, BFF))).toEqual([200, 200, 429, 429]);
    // Nothing until the minute closes: one line per class per minute, however many 429s.
    expect(logger.warnings()).toEqual([]);

    vi.advanceTimersByTime(60_000);
    const message = "API rate limit rejected requests in the last minute";
    expect(logger.warnings()).toEqual([
      {
        level: "warn",
        message,
        meta: { bucket: "unauthenticated", rejected: 3, capPerMinute: 1, lastClient: "203.0.113.x" },
      },
      { level: "warn", message, meta: { bucket: "token", rejected: 2, capPerMinute: 2, lastClient: "10.8.0.x" } },
    ]);
    const logged = JSON.stringify(logger.lines);
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain(OUTSIDER);
    expect(logged).not.toContain(BFF);

    // A quiet minute adds nothing; the next minute's 429s get a line of their own.
    vi.advanceTimersByTime(60_000);
    expect(logger.warnings()).toHaveLength(2);
    expect(times(2, () => send({}, OUTSIDER))).toEqual([200, 429]);
    vi.advanceTimersByTime(60_000);
    expect(logger.warnings()).toHaveLength(3);
    expect(logger.warnings()[2].meta).toMatchObject({ bucket: "unauthenticated", rejected: 1 });
  });
});

describe("ApiServer /pairs/:address cache", () => {
  let booted: Awaited<ReturnType<typeof bootServer>> | undefined;
  let calls: string[];
  /** What analytics.pair does next; tests swap it to fail or miss. */
  let impl: (address: string) => Promise<PairDTO | undefined>;
  const PAIR = pairDto(tokenDto(A, null), tokenDto(WETH, null));

  const analytics = {
    pair: async (address: string) => {
      calls.push(address);
      // Yield a tick so concurrent cold requests genuinely overlap.
      await new Promise((resolve) => setImmediate(resolve));
      return impl(address);
    },
  } as unknown as AnalyticsService;

  beforeEach(async () => {
    calls = [];
    // A fresh DTO per build, as the real analytics returns — the logo pass mutates it.
    impl = async () => structuredClone(PAIR);
    booted = await bootServer(analytics);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await booted?.close();
    booted = undefined;
  });

  const get = (address: string) => fetch(`${booted!.base}/api/pairs/${address}`);

  it("serves a repeat poll inside the TTL from cache — the same bytes, logos applied", async () => {
    const first = await get(PAIR.address);
    const firstBody = await first.text();
    // Same pair, checksummed casing: one normalized key.
    const second = await get(PAIR.address.toUpperCase().replace("0X", "0x"));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(firstBody);
    expect(calls).toEqual([PAIR.address]);
    const body = JSON.parse(firstBody) as PairDTO;
    expect(body.base.logoUrl).toBe("https://cdn/a.png");
    expect(body.quote.logoUrl).toBe("https://cdn/weth.png");
  });

  it("rebuilds once the TTL has passed", async () => {
    const advance = shiftClock();
    await get(PAIR.address);
    // Real time keeps running underneath, so stay well clear of the boundary.
    advance(4_000);
    await get(PAIR.address);
    expect(calls).toHaveLength(1);
    advance(1_000);
    await get(PAIR.address);
    expect(calls).toHaveLength(2);
  });

  it("collapses concurrent cold polls into one build", async () => {
    const results = await Promise.all([get(PAIR.address), get(PAIR.address), get(PAIR.address)]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(calls).toHaveLength(1);
  });

  it("caches neither an error nor a not-found", async () => {
    impl = async () => {
      throw new Error("canceling statement due to statement timeout");
    };
    expect((await get(PAIR.address)).status).toBe(500);
    impl = async () => structuredClone(PAIR);
    expect((await get(PAIR.address)).status).toBe(200);
    expect(calls).toHaveLength(2);

    impl = async () => undefined;
    const missing = await get(MISSING);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "pair not found" });
    expect((await get(MISSING)).status).toBe(404);
    expect(calls).toHaveLength(4);
  });
});

describe("ApiServer /listed-tokens cache", () => {
  let booted: Awaited<ReturnType<typeof bootServer>> | undefined;
  let calls: string[];
  let fail: boolean;

  const analytics = {
    listedTokens: async (limit: number, sort: string) => {
      calls.push(`${sort}|${limit}`);
      await new Promise((resolve) => setImmediate(resolve));
      if (fail) throw new Error("canceling statement due to statement timeout");
      return [{ address: A, symbol: "AAAA", limit, sort }] as unknown as ListedTokenDTO[];
    },
  } as unknown as AnalyticsService;

  beforeEach(async () => {
    calls = [];
    fail = false;
    booted = await bootServer(analytics);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await booted?.close();
    booted = undefined;
  });

  const get = (query = "") => fetch(`${booted!.base}/api/listed-tokens${query}`);

  it("serves a repeat poll inside the TTL from cache, byte for byte", async () => {
    const first = await (await get()).text();
    expect(await (await get()).text()).toBe(first);
    expect(calls).toEqual(["volume|100"]);
  });

  it("keys on the normalized sort and the clamped limit", async () => {
    // Unrecognized sorts already ranked by volume, so they share its entry.
    await get();
    await get("?sort=volume");
    await get("?sort=bogus");
    await get("?limit=0");
    expect(calls).toEqual(["volume|100"]);
    await get("?sort=liquidity");
    await get("?sort=mcap&limit=5000");
    expect(calls).toEqual(["volume|100", "liquidity|100", "mcap|1000"]);
  });

  it("rebuilds once the TTL has passed", async () => {
    const advance = shiftClock();
    await get();
    advance(5_000);
    await get();
    expect(calls).toEqual(["volume|100", "volume|100"]);
  });

  it("collapses concurrent cold polls into one build", async () => {
    const results = await Promise.all([get(), get(), get()]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(calls).toHaveLength(1);
  });

  it("does not cache an error", async () => {
    fail = true;
    expect((await get()).status).toBe(500);
    fail = false;
    expect((await get()).status).toBe(200);
    expect(calls).toHaveLength(2);
  });
});

describe("normalizeListedTokenSort", () => {
  it("passes the known sorts through and maps everything else to volume", () => {
    for (const s of ["volume", "liquidity", "mcap", "recent"]) expect(normalizeListedTokenSort(s)).toBe(s);
    for (const s of [undefined, "", "Liquidity", "price", ["liquidity", "mcap"]]) {
      expect(normalizeListedTokenSort(s)).toBe("volume");
    }
  });
});

describe("ApiServer /pairs versions and confirmed filters", () => {
  let booted: Awaited<ReturnType<typeof bootServer>> | undefined;
  let calls: Array<{ limit: number; sort: string; versions: readonly string[] | undefined; confirmed: boolean }>;
  const PAIR = pairDto(tokenDto(A, null), tokenDto(WETH, null));

  const analytics = {
    pairs: async (limit: number, sort: string, versions: readonly string[] | undefined, confirmed: boolean) => {
      calls.push({ limit, sort, versions, confirmed });
      return [structuredClone(PAIR)];
    },
  } as unknown as AnalyticsService;

  beforeEach(async () => {
    calls = [];
    booted = await bootServer(analytics);
  });

  afterEach(async () => {
    await booted?.close();
    booted = undefined;
  });

  const get = (query = "") => fetch(`${booted!.base}/api/pairs${query}`);

  it("asks for every version, ungated, when the parameters are absent or blank, as before they existed", async () => {
    expect((await get()).status).toBe(200);
    expect((await get("?sort=liquidity&limit=50")).status).toBe(200);
    expect((await get("?versions=&confirmed=")).status).toBe(200);
    expect(calls).toEqual([
      { limit: 100, sort: "volume", versions: undefined, confirmed: false },
      { limit: 50, sort: "liquidity", versions: undefined, confirmed: false },
      { limit: 100, sort: "volume", versions: undefined, confirmed: false },
    ]);
  });

  it("hands the service the canonical filter, and serves its rows with logos applied", async () => {
    const res = await get("?sort=liquidity&limit=50&versions=v2,v3");
    expect(res.status).toBe(200);
    const [row] = (await res.json()) as PairDTO[];
    expect(row.base.logoUrl).toBe("https://cdn/a.png");

    await get("?versions=V3,v2,v3");
    await get("?versions=v2&versions=v3");
    // All three is no filter, so it shares the unfiltered cache entry.
    await get("?versions=v4,v3,v2");
    expect(calls.map((c) => c.versions)).toEqual([["v2", "v3"], ["v2", "v3"], ["v2", "v3"], undefined]);
    expect(calls[0]).toMatchObject({ limit: 50, sort: "liquidity" });
  });

  it("refuses an unknown version with a 400 and builds nothing", async () => {
    for (const query of ["?versions=v5", "?versions=v2,v5", "?versions=v2,all", "?versions[a]=v2"]) {
      const res = await get(query);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "versions may name only v2, v3 and v4" });
    }
    expect(calls).toEqual([]);
  });

  it("hands the service the reserve gate for confirmed=1, the DeFi LP list's query", async () => {
    expect((await get("?sort=liquidity&limit=50&versions=v2,v3&confirmed=1")).status).toBe(200);
    expect((await get("?confirmed=0")).status).toBe(200);
    expect(calls).toEqual([
      { limit: 50, sort: "liquidity", versions: ["v2", "v3"], confirmed: true },
      { limit: 100, sort: "volume", versions: undefined, confirmed: false },
    ]);
  });

  it("refuses any other confirmed value with a 400 and builds nothing", async () => {
    for (const query of ["?confirmed=true", "?confirmed=yes", "?confirmed=2", "?confirmed=1&confirmed=1", "?confirmed[a]=1"]) {
      const res = await get(query);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "confirmed may be only 1 or 0" });
    }
    expect(calls).toEqual([]);
  });
});

describe("ApiServer shutdown", () => {
  /**
   * stop() waited on server.close(), which the web app's kept-alive fetch
   * sockets never let call back under load: the drain spent its whole budget,
   * then the pools closed under requests still being served, each one a 500
   * and a "Request failed" ERROR line (review, 2026-10-07).
   */
  const POOL_CLOSED = "Cannot use a pool after calling end on the pool";
  let env: ReturnType<typeof makeEnv> | undefined;
  let server: ApiServer | undefined;
  let load: ReturnType<typeof keepAliveLoad> | undefined;

  afterEach(async () => {
    load?.stop();
    load = undefined;
    // A stop() that never called back still holds the port: drop its sockets.
    (server as unknown as { server?: Server } | undefined)?.server?.closeAllConnections();
    await server?.stop().catch(() => {});
    server = undefined;
    env?.db.close();
    env = undefined;
  });

  /** A real server whose GET /api/launchpad-status runs `launchpadStatus`. */
  async function boot(launchpadStatus: () => Promise<unknown>, logger: ILogger = new NoopLogger()): Promise<string> {
    env = makeEnv();
    const logos = new LogoEnrichmentService(
      env.repos.tokens,
      new DexscreenerLogoService("robinhood", false, logger),
      logger,
    );
    server = await makeServer(logos, logger, { launchpadStatus } as unknown as AnalyticsService);
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    return `http://127.0.0.1:${address.port}`;
  }

  it("stops while a client keeps reusing its kept-alive sockets", async () => {
    const base = await boot(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { ok: true };
    });
    load = keepAliveLoad(`${base}/api/launchpad-status`, { sockets: 4 });
    await load.served(8); // every socket has been reused at least once

    expect(await settlesWithin(server!.stop(), 2_000)).toBe("settled");
  });

  it("logs a request that meets the closed pools while stopping as a quiet stop, not an error", async () => {
    const logger = new LevelLogger();
    let fail!: () => void;
    let entered!: () => void;
    const inFlight = new Promise<void>((resolve) => (entered = resolve));
    const base = await boot(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(new Error(POOL_CLOSED));
          entered();
        }),
      logger,
    );
    const response = fetch(`${base}/api/launchpad-status`);
    await inFlight;

    const stopping = server!.stop();
    fail(); // the request outlived the drain, and the pools closed under it
    expect((await response).status).toBe(500);
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("info").filter((l) => l.meta?.stopping === true).map((l) => l.message)).toEqual([
      "Request failed",
    ]);
    expect(await settlesWithin(stopping, 1_000)).toBe("settled");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { NestIndexer } from "@/blockchain/adapters/nest-indexer";
import type { IndexerPort } from "@/blockchain/interfaces/indexer-port";

const BASE = "http://nest.test/api";
const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const V2_FACTORY = "0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f";
const V3_FACTORY = "0x1f7d7550b1b028f7571e69a784071f0205fd2efa";
/** v4 rows carry the pool's hook as `factory`; hookless pools carry zero. */
const NO_HOOK = "0x0000000000000000000000000000000000000000";

const V2_POOL = "0x00000000000000000000000000000000000002a2";
const V3_POOL = "0x00000000000000000000000000000000000003a3";
const V4_POOL = "0x00000000000000000000000000000000000004a4";
const V4_POOL_B = "0x00000000000000000000000000000000000004b4";

/** One row of the backend's GET /pairs, as backend/src/api/AnalyticsService.ts shapes it. */
function nestPair(address: string, version: "v2" | "v3" | "v4") {
  return {
    address,
    factory: version === "v2" ? V2_FACTORY : version === "v3" ? V3_FACTORY : NO_HOOK,
    createdBlock: 1,
    version,
    feeTier: version === "v2" ? 3000 : version === "v3" ? 500 : 9000,
    base: { address: `0x${address.slice(-4).padStart(40, "b")}`, symbol: `T${version}`, name: "Token", decimals: 6, logoUrl: null },
    quote: { address: WETH, symbol: "WETH", name: "Wrapped Ether", decimals: 18, logoUrl: null },
    reserveBase: 1_000,
    reserveQuote: 10,
    priceNative: 0.01,
    priceUsd: 25,
    marketCapUsd: null,
    liquidityUsd: 50_000,
    liquidityNative: 20,
    volume24hUsd: 1_000,
    volume24hNative: 0.4,
    txns24h: 5,
    priceChange24h: null,
    lastTs: 1_700_000_000,
  };
}

type Reply = unknown[] | "fail" | number;

/** Stubs fetch with one reply per call: a body, "fail" (network error) or an HTTP status. */
function stubBackend(...replies: Reply[]) {
  const calls: Array<{ url: URL; init: RequestInit & { next?: unknown } }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init: RequestInit) => {
      calls.push({ url: new URL(input), init });
      const reply = replies.shift();
      if (reply === undefined) throw new Error(`unexpected request: ${input}`);
      if (reply === "fail") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      if (typeof reply === "number") return new Response("{}", { status: reply });
      return Response.json(reply);
    }),
  );
  return calls;
}

/** fetchDefiPools must not reach the DexScreener fallback; an empty stub throws if it does. */
const indexer = () => new NestIndexer(BASE, {} as IndexerPort);

describe("NestIndexer.fetchDefiPools", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("asks the backend for the deepest v2/v3 pools with confirmed reserves, filtered before its limit", async () => {
    const calls = stubBackend([nestPair(V2_POOL, "v2"), nestPair(V3_POOL, "v3")]);

    const pools = await indexer().fetchDefiPools();

    expect(calls).toHaveLength(1);
    const { url } = calls[0];
    expect(url.origin + url.pathname).toBe(`${BASE}/pairs`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ sort: "liquidity", limit: "50", versions: "v2,v3", confirmed: "1" });
    expect(pools.map((p) => [p.poolHash, p.version, p.fee, p.factory])).toEqual([
      [V2_POOL, "v2", 3000, V2_FACTORY],
      [V3_POOL, "v3", 500, V3_FACTORY],
    ]);
    expect(pools[0]).toMatchObject({ token0: "Tv2", token1: "WETH", token0Decimals: 6, token1Decimals: 18, tvl: 50_000 });
  });

  it("still drops v4 rows when the backend sends them, as one older than `versions` does", async () => {
    const calls = stubBackend([nestPair(V4_POOL, "v4"), nestPair(V2_POOL, "v2"), nestPair(V4_POOL_B, "v4"), nestPair(V3_POOL, "v3")]);

    const pools = await indexer().fetchDefiPools();

    expect(pools.map((p) => p.poolHash)).toEqual([V2_POOL, V3_POOL]);
    expect(calls).toHaveLength(1);
  });

  it("answers an older backend's all-v4 top with an empty list and no further reads", async () => {
    const calls = stubBackend([nestPair(V4_POOL, "v4"), nestPair(V4_POOL_B, "v4")]);

    expect(await indexer().fetchDefiPools()).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("retries a failed read once, uncached and filtered, and still drops v4", async () => {
    // A cold backend build can outlast the 15 s timeout; the retry joins it. Its
    // answer here includes v4 rows, which the old fallback relabelled as v2.
    const calls = stubBackend("fail", [nestPair(V4_POOL, "v4"), nestPair(V3_POOL, "v3")]);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const pools = await indexer().fetchDefiPools();

    expect(pools.map((p) => [p.poolHash, p.version])).toEqual([[V3_POOL, "v3"]]);
    expect(calls).toHaveLength(2);
    expect(calls[1].url.href).toBe(calls[0].url.href);
    expect(calls[1].init.cache).toBe("no-store");
    expect(calls[0].init.cache).toBeUndefined();
  });

  it("retries an empty answer once, then gives an empty list when both reads come back with nothing", async () => {
    let calls = stubBackend([], [nestPair(V2_POOL, "v2")]);
    expect((await indexer().fetchDefiPools()).map((p) => p.poolHash)).toEqual([V2_POOL]);
    expect(calls).toHaveLength(2);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    calls = stubBackend(500, "fail");
    expect(await indexer().fetchDefiPools()).toEqual([]);
    expect(calls).toHaveLength(2);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Pair, Token } from "../types";
import { KNOWN_NATIVE_USD_V4_POOLS, KNOWN_STABLECOIN_ADDRESSES, PriceService, valuationAtRate } from "./PriceService";

/**
 * Regression cover for the token-metadata memo.
 *
 * decimals()/isStable() used to run a token SELECT on EVERY call — a WETH-pair
 * valueSwap paid ~4 of them, and the same misses sat under nearly every hot API
 * endpoint (buildPairDTO → pairLiquidity). Decimals and symbol are immutable
 * once a token row is indexed, so the memo is permanent (size-capped only).
 * The one sharp edge these cases pin: a repo MISS must not be cached, or a
 * token indexed later would be stuck with the 18-decimals fallback forever.
 */

const WETH = "0xeeee000000000000000000000000000000000000";
const TOK = "0x1111000000000000000000000000000000000000";
/** The factory of the fixture pools; trusted where a test needs a USD reference. */
const FACTORY = "0xfac0000000000000000000000000000000000000";

function token(address: string, symbol: string, decimals: number): Token {
  return {
    address,
    symbol,
    name: symbol,
    decimals,
    totalSupply: "0",
    firstSeenBlock: 1,
  };
}

function wethPair(): Pair {
  return {
    address: "0xpair000000000000000000000000000000000000",
    token0: WETH,
    token1: TOK,
    factory: "0xfac0000000000000000000000000000000000000",
    createdBlock: 1,
    reserve0: "1000000000000000000", // 1 WETH
    reserve1: "2000000",
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 1,
    lastTs: 1_700_000_000,
  };
}

/** A PriceService over a counting token repo and an empty pair graph. */
function harness(seed: Token[]) {
  const store = new Map<string, Token>(seed.map((t) => [t.address, t]));
  const counts = new Map<string, number>();
  const service = new PriceService(
    { listByToken: async () => [], listStableCounterparties: async () => [] } as never,
    {
      get: async (address: string) => {
        counts.set(address, (counts.get(address) ?? 0) + 1);
        return store.get(address);
      },
    } as never,
    { wrappedNative: WETH, stablecoins: [], trustedFactories: [], minLiquidityNative: 0 } as never,
  );
  return { service, counts, store };
}

describe("PriceService token-metadata memo", () => {
  it("hits the repo once per token across repeated decimals lookups", async () => {
    const { service, counts } = harness([token(WETH, "WETH", 18), token(TOK, "TOK", 6)]);

    // pairLiquidity reads decimals for both sides; a second call must be served
    // entirely from the memo.
    const first = await service.pairLiquidity(wethPair());
    const second = await service.pairLiquidity(wethPair());

    expect(first.native).toBe(2); // WETH fast path: 2 x 1 WETH reserve
    expect(second.native).toBe(2);
    expect(counts.get(WETH)).toBe(1);
    expect(counts.get(TOK)).toBe(1);
  });

  it("memoizes the symbol-derived stable flag", async () => {
    const usdc = "0x3333000000000000000000000000000000000000";
    const { service, counts } = harness([token(usdc, "USDC", 6)]);

    expect(await service.isStablecoin(usdc)).toBe(true);
    expect(await service.isStablecoin(usdc)).toBe(true);
    expect(counts.get(usdc)).toBe(1);
  });

  it("does not cache a repo miss — a token indexed later gets its real metadata", async () => {
    const late = "0x4444000000000000000000000000000000000000";
    const { service, counts, store } = harness([]);

    // Unknown at first: falls back, but the miss must NOT stick.
    expect(await service.isStablecoin(late)).toBe(false);
    expect(counts.get(late)).toBe(1);

    // The indexer catches up and writes the token row.
    store.set(late, token(late, "USDC", 6));
    expect(await service.isStablecoin(late)).toBe(true);
    expect(counts.get(late)).toBe(2);

    // And from here on it is memoized like any other indexed token.
    expect(await service.isStablecoin(late)).toBe(true);
    expect(counts.get(late)).toBe(2);
  });
});

/**
 * Artifact-price guards. Live incident: a junk airdrop "priced" at 8e44 USD —
 * a V3 pool initialized at a fantasy sqrtPriceX96 with just enough reserve to
 * pass the depth gate — put a 51-digit USD total on the explorer's address
 * hero. Prices beyond MAX_PLAUSIBLE_PRICE_NATIVE, and V3 spot prices that
 * value the pool's own token reserve at more than 1e6x its native-side depth,
 * are routes to skip, not information.
 */
describe("PriceService artifact-price guards", () => {
  const SCAM = "0x5555000000000000000000000000000000000000";

  function pricedHarness(pairs: Pair[], tokens: Token[]) {
    const store = new Map<string, Token>(tokens.map((t) => [t.address, t]));
    return new PriceService(
      {
        listStableCounterparties: async () => [],
        listByToken: async (addr: string) =>
          pairs.filter((p) => p.token0 === addr || p.token1 === addr),
      } as never,
      { get: async (address: string) => store.get(address) } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [], minLiquidityNative: 0.001 } as never,
    );
  }

  function pair(overrides: Partial<Pair>): Pair {
    return { ...wethPair(), ...overrides };
  }

  it("rejects a V2 route whose reserve ratio implies an implausible price", async () => {
    // 10 WETH against 3 wei of token: passes dust + depth gates, "prices" the
    // token at ~3.3e18 WETH each. The ceiling must reject it -> unpriced.
    const scamPool = pair({
      address: "0xscam000000000000000000000000000000000000",
      token0: WETH,
      token1: SCAM,
      reserve0: "10000000000000000000", // 10 WETH
      reserve1: "3", // 3 wei of an 18-decimals token
    });
    const svc = pricedHarness([scamPool], [token(WETH, "WETH", 18), token(SCAM, "SCAM", 18)]);

    expect(await svc.tokenPriceNative(SCAM)).toBeNull();
  });

  it("rejects a V3 spot price inconsistent with the pool's actual depth", async () => {
    // sqrtPriceX96 chosen so token1's price is ~1e5 WETH — under the absolute
    // ceiling, but valuing the pool's 1,000-token reserve at ~1e8 WETH against
    // a 2-WETH depth: 5e7x the slack allows. State, not a market.
    const sqrtAbsurd = String(BigInt(Math.round(Math.sqrt(1e-5) * 2 ** 48)) << 48n);
    const v3Scam = pair({
      address: "0xv3sc000000000000000000000000000000000000",
      token0: WETH,
      token1: SCAM,
      version: "v3",
      sqrtPriceX96: sqrtAbsurd,
      reserve0: "2000000000000000000", // 2 WETH real depth
      reserve1: "1000000000000000000000", // 1,000 tokens
    });
    const svc = pricedHarness([v3Scam], [token(WETH, "WETH", 18), token(SCAM, "SCAM", 18)]);

    expect(await svc.tokenPriceNative(SCAM)).toBeNull();
  });

  it("still prices a token when a sane pool coexists with an artifact pool", async () => {
    const scamPool = pair({
      address: "0xscam000000000000000000000000000000000000",
      token0: WETH,
      token1: SCAM,
      reserve0: "10000000000000000000",
      reserve1: "3",
    });
    const sanePool = pair({
      address: "0xsane000000000000000000000000000000000000",
      token0: WETH,
      token1: SCAM,
      reserve0: "1000000000000000000", // 1 WETH
      reserve1: "2000000000000000000000", // 2,000 tokens -> 0.0005 WETH each
    });
    const svc = pricedHarness(
      [scamPool, sanePool],
      [token(WETH, "WETH", 18), token(SCAM, "SCAM", 18)],
    );

    const price = await svc.tokenPriceNative(SCAM);
    expect(price).not.toBeNull();
    expect(price!).toBeCloseTo(0.0005, 6);
  });
});

/**
 * Non-WETH pair execution-price orientation.
 *
 * valueSwap documents its non-native "price" as token0 priced in token1 — the
 * same quote-per-base shape the WETH branch produces (WETH per token). The
 * implementation had it inverted (t0Adj / t1Adj = token1 priced in token0),
 * flipping the price direction of every non-WETH pair's candles. This pins the
 * documented orientation with an asymmetric trade so the reciprocal cannot pass.
 */
describe("PriceService.valueSwap non-WETH price orientation", () => {
  const TOK_A = "0x6666000000000000000000000000000000000000"; // token0
  const TOK_B = "0x7777000000000000000000000000000000000000"; // token1

  function nonWethPair(): Pair {
    return {
      address: "0xabpair00000000000000000000000000000000000",
      token0: TOK_A,
      token1: TOK_B,
      factory: "0xfac0000000000000000000000000000000000000",
      createdBlock: 1,
      reserve0: "0",
      reserve1: "0",
      version: "v2",
      sqrtPriceX96: null,
      feeTier: 3000,
      lastBlock: 1,
      lastTs: 1_700_000_000,
    };
  }

  it("prices token0 IN token1: 100 A in, 200 B out ⇒ price 2, not 0.5", async () => {
    // Empty pair graph: neither side routes to WETH, so only the execution
    // ratio is produced — exactly the branch under test.
    const { service } = harness([token(TOK_A, "AAA", 18), token(TOK_B, "BBB", 18)]);

    const v = await service.valueSwap(
      nonWethPair(),
      (100n * 10n ** 18n).toString(), // amount0In: 100 A entered the pool
      "0",
      "0",
      (200n * 10n ** 18n).toString(), // amount1Out: 200 B left the pool
    );

    // One token0 fetched two token1 — quote volume over base volume.
    expect(v.price).toBeCloseTo(2, 9);
    // No native route exists, so no USD/native valuation is invented.
    expect(v.priceUsd).toBeNull();
    expect(v.amountNative).toBeNull();
  });

  it("respects decimals: the ratio is over human-adjusted amounts", async () => {
    const { service } = harness([token(TOK_A, "AAA", 6), token(TOK_B, "BBB", 18)]);

    const v = await service.valueSwap(
      nonWethPair(),
      (100n * 10n ** 6n).toString(), // 100 A at 6 decimals
      "0",
      "0",
      (50n * 10n ** 18n).toString(), // 50 B at 18 decimals
    );

    expect(v.price).toBeCloseTo(0.5, 9);
  });

  it("yields null when no token0 volume moved (nothing to price)", async () => {
    const { service } = harness([token(TOK_A, "AAA", 18), token(TOK_B, "BBB", 18)]);
    const v = await service.valueSwap(nonWethPair(), "0", "0", "0", "0");
    expect(v.price).toBeNull();
  });
});

/**
 * Regression cover for the recursion memo (2026-08-22 indexer stall).
 *
 * priceNativeRec re-walked every intermediary's pair set on every branch:
 * pricing N tokens that all route through one hub token issued N listByToken
 * calls for the hub inside a single TTL window — ~129 pair queries per priced
 * token at the 128-pair cap, which pinned the indexer's main thread and stalled
 * the DEX live tail into a permanent skip-ahead loop.
 */
describe("PriceService recursion memo", () => {
  const B = "0xbbbb000000000000000000000000000000000000";
  const A1 = "0xaaa1000000000000000000000000000000000000";
  const A2 = "0xaaa2000000000000000000000000000000000000";

  function pairOf(address: string, token0: string, token1: string): Pair {
    return {
      address,
      token0,
      token1,
      factory: "0xfac0000000000000000000000000000000000000",
      createdBlock: 1,
      reserve0: "1000000000000000000000", // 1000e18
      reserve1: "1000000000000000000000",
      version: "v2",
      sqrtPriceX96: null,
      feeTier: 3000,
      lastBlock: 1,
      lastTs: 1_700_000_000,
    };
  }

  function graphHarness() {
    const graph = new Map<string, Pair[]>([
      [A1, [pairOf("0xp01000000000000000000000000000000000000", A1, B)]],
      [A2, [pairOf("0xp02000000000000000000000000000000000000", A2, B)]],
      // The hub lists only its WETH pair so listByToken counts stay a clean
      // measure of memo behavior (spoke pairs on the hub would recurse into
      // the other spokes at hops 0 and muddy the counts).
      [B, [pairOf("0xp03000000000000000000000000000000000000", B, WETH)]],
    ]);
    const listCounts = new Map<string, number>();
    const service = new PriceService(
      {
        listByToken: async (address: string) => {
          listCounts.set(address, (listCounts.get(address) ?? 0) + 1);
          return graph.get(address) ?? [];
        },
      } as never,
      { get: async (address: string) => token(address, "T", 18) } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [], minLiquidityNative: 0 } as never,
    );
    return { service, listCounts };
  }

  it("prices two tokens through a shared hub with ONE walk of the hub's pairs", async () => {
    const { service, listCounts } = graphHarness();

    expect(await service.tokenPriceNative(A1)).toBe(1);
    expect(await service.tokenPriceNative(A2)).toBe(1);

    expect(listCounts.get(A1)).toBe(1);
    expect(listCounts.get(A2)).toBe(1);
    // The hub was walked once for A1's route; A2's route memo-hit it.
    expect(listCounts.get(B)).toBe(1);
  });

  it("keys the memo by depth — the hub priced at full depth is a separate entry", async () => {
    const { service, listCounts } = graphHarness();

    await service.tokenPriceNative(A1); // caches B at hops=1
    expect(await service.tokenPriceNative(B)).toBe(1); // full-depth walk of B
    // A fresh top-level walk of B (hops=2) must not be satisfied by the
    // shallow hops=1 entry: it walks B's pairs itself.
    expect(listCounts.get(B)).toBe(2);
  });
});

/**
 * getNativeUsd: stable-anchored candidates + single-flight.
 *
 * listByToken(wnative) matched ~93% of the pairs table (parallel seq scan,
 * ~880ms, 65MB disk spill every TTL expiry) and its LIMIT-128-by-last_ts cap
 * meant the reference WETH/stable pool dropped out whenever 128 other WETH
 * pairs out-traded it. The stable-anchored query has neither failure mode, and
 * concurrent expiry callers share one recompute.
 */
describe("PriceService.getNativeUsd", () => {
  const USDG = "0x5555000000000000000000000000000000000000";

  function usdHarness() {
    let calls = 0;
    const wethStablePair: Pair = {
      address: "0xpusd000000000000000000000000000000000000",
      token0: WETH,
      token1: USDG,
      factory: "0xfac0000000000000000000000000000000000000",
      createdBlock: 1,
      reserve0: "1000000000000000000", // 1 WETH
      reserve1: "2500000000", // 2500 USDG at 6 decimals
      version: "v2",
      sqrtPriceX96: null,
      feeTier: 3000,
      lastBlock: 1,
      lastTs: Math.floor(Date.now() / 1000) - 60, // trading now — the liveness gate is real
    };
    const service = new PriceService(
      {
        listStableCounterparties: async () => {
          calls += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
          return [wethStablePair];
        },
        listByToken: async () => {
          throw new Error("getNativeUsd must not walk the full wnative pair set");
        },
      } as never,
      {
        get: async (address: string) =>
          address === USDG ? token(USDG, "USDG", 6) : token(address, "WETH", 18),
      } as never,
      { wrappedNative: WETH, stablecoins: [USDG], trustedFactories: [FACTORY], minLiquidityNative: 0 } as never,
    );
    return { service, callCount: () => calls };
  }

  it("derives the rate from stable-anchored candidates only", async () => {
    const { service } = usdHarness();
    expect(await service.getNativeUsd()).toBe(2500);
  });

  it("ignores a deep but dead pool — liveness beats depth for the reference rate", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const deadDeep: Pair = {
      address: "0xpdead00000000000000000000000000000000000",
      token0: WETH,
      token1: USDG,
      factory: "0xfac0000000000000000000000000000000000000",
      createdBlock: 1,
      reserve0: (99_000n * 10n ** 18n).toString(), // 99k claimed WETH
      reserve1: "183901999000000", // implies ~1857 — deep, in-band, and dead
      version: "v2",
      sqrtPriceX96: null,
      feeTier: 3000,
      lastBlock: 1,
      lastTs: nowSec - 28 * 86_400, // last trade a month ago
    };
    const liveShallow: Pair = {
      address: "0xplive00000000000000000000000000000000000",
      token0: WETH,
      token1: USDG,
      factory: "0xfac0000000000000000000000000000000000000",
      createdBlock: 2,
      reserve0: (10n * 10n ** 18n).toString(), // 10 WETH
      reserve1: "24300000000", // 24,300 USDG → 2430, trading now
      version: "v2",
      sqrtPriceX96: null,
      feeTier: 3000,
      lastBlock: 2,
      lastTs: nowSec - 60,
    };
    const service = new PriceService(
      { listStableCounterparties: async () => [deadDeep, liveShallow] } as never,
      {
        get: async (address: string) =>
          address === USDG ? token(USDG, "USDG", 6) : token(address, "WETH", 18),
      } as never,
      { wrappedNative: WETH, stablecoins: [USDG], trustedFactories: [FACTORY], minLiquidityNative: 0 } as never,
    );
    expect(await service.getNativeUsd()).toBe(2430);
  });

  it("single-flights concurrent recomputes and then serves the cache", async () => {
    const { service, callCount } = usdHarness();
    const [a, b] = await Promise.all([service.getNativeUsd(), service.getNativeUsd()]);
    expect(a).toBe(2500);
    expect(b).toBe(2500);
    expect(callCount()).toBe(1);
    expect(await service.getNativeUsd()).toBe(2500); // within TTL — cache hit
    expect(callCount()).toBe(1);
  });
});

/**
 * The native/USD reference reprices the whole site, and both halves of a pool's
 * claim to it are free to forge: anyone can deploy a token named "USDC", and
 * anyone can deploy a factory or a pool that reports one. So the stable side
 * must be known by address and the pool must have a trusted origin.
 */
describe("PriceService.getNativeUsd reference provenance", () => {
  const USDG = "0x5555000000000000000000000000000000000000"; // configured below
  const FAKE_USDC = "0x6666000000000000000000000000000000000000"; // the symbol, not the coin
  const nowSec = Math.floor(Date.now() / 1000);
  const pool = (address: string, over: Partial<Pair> = {}): Pair => ({
    address,
    token0: WETH,
    token1: USDG,
    factory: FACTORY,
    createdBlock: 1,
    reserve0: (10n * 10n ** 18n).toString(), // 10 WETH
    reserve1: "24300000000", // 24,300 USDG at 6 decimals → 2430
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 1,
    lastTs: nowSec - 60,
    ...over,
  });
  /** 1,000 WETH : 3,000,000 at 6 decimals → a deep, in-band, plausible 3000. */
  const deep = { reserve0: (1000n * 10n ** 18n).toString(), reserve1: "3000000000000" };
  const tokens = {
    get: async (address: string) =>
      address === USDG
        ? token(USDG, "USDG", 6)
        : address === FAKE_USDC
          ? token(FAKE_USDC, "USDC", 6)
          : address === KNOWN_STABLECOIN_ADDRESSES[0]
            ? token(address, "USDG", 6)
            : token(address, "WETH", 18),
  } as never;
  const service = (candidates: Pair[], dex: { stablecoins: string[]; trustedFactories: string[] }) =>
    new PriceService({ listStableCounterparties: async () => candidates } as never, tokens, {
      wrappedNative: WETH,
      minLiquidityNative: 0,
      ...dex,
    } as never);
  const configured = { stablecoins: [USDG], trustedFactories: [FACTORY] };

  it("never elects a deeper pool whose stable side only carries a stable symbol", async () => {
    const fake = pool("0xpfake00000000000000000000000000000000000", { ...deep, token1: FAKE_USDC });
    const real = pool("0xpreal00000000000000000000000000000000000");
    const s = service([fake, real], configured);
    expect(await s.getNativeUsd()).toBe(2430);
    expect(await s.nativeUsdReferencePool()).toBe("0xpreal00000000000000000000000000000000000");
  });

  it("never elects a deeper WETH/stable pool from a factory outside the trusted set", async () => {
    const counterfeit = pool("0xpcntf00000000000000000000000000000000000", {
      ...deep,
      factory: "0xbad0000000000000000000000000000000000000",
    });
    const real = pool("0xpreal00000000000000000000000000000000000");
    expect(await service([counterfeit, real], configured).getNativeUsd()).toBe(2430);
  });

  it("answers null rather than fall back to a pool that fails either rule", async () => {
    const fake = pool("0xpfake00000000000000000000000000000000000", { token1: FAKE_USDC });
    const untrusted = pool("0xpcntf00000000000000000000000000000000000", { factory: "0xbad0000000000000000000000000000000000000" });
    const s = service([fake, untrusted], configured);
    expect(await s.getNativeUsd()).toBeNull();
    expect(await s.nativeUsdReferencePool()).toBeNull();
  });

  const usdg = KNOWN_STABLECOIN_ADDRESSES[0];
  /** The listed v4 reference: 10 WETH : 25,000 USDG at 2500. */
  const listedV4 = pool("0xpv4000000000000000000000000000000000000", {
    token0: usdg, // 0x5fc5… sorts below this suite's WETH
    token1: WETH,
    factory: "0x06a889870c8f83640d6816319f72e2aa579b6080",
    version: "v4",
    reserve0: "25000000000", // 25,000 USDG
    reserve1: (10n * 10n ** 18n).toString(), // 10 WETH
    // (20000 · 2^96)² · 10^(6−18) = 4e-4 WETH per USDG → 2500 USDG per WETH.
    sqrtPriceX96: (20_000n * 2n ** 96n).toString(),
    feeTier: null,
    poolId: KNOWN_NATIVE_USD_V4_POOLS[0],
  });
  /**
   * What one transaction leaves on any other WETH/USDG v4 pool: its price moved
   * to ~45,000 while it was empty, then one swap inside a flash-added one-tick
   * position, so the virtual reserves stored from that Swap (L, sqrtPriceX96)
   * claim 4.7M WETH that were never posted.
   */
  const sqrtFlash = 4714n * 2n ** 96n; // 4714² · 10^(6−18) WETH per USDG → ~45,000 USDG per WETH
  const flashV4 = (over: Partial<Pair> = {}) =>
    pool("0xpv4flash000000000000000000000000000000", {
      ...listedV4,
      address: "0xpv4flash000000000000000000000000000000",
      factory: "0x0000000000000000000000000000000000000000", // hookless
      reserve0: ((4_700_000n * 10n ** 18n) / 4714n ** 2n).toString(),
      reserve1: (4_700_000n * 10n ** 18n).toString(),
      sqrtPriceX96: sqrtFlash.toString(),
      poolId: "0x0b63d0e0d6b43c390da16c33a7d263c86a187ec664b1e1729f0d846a818f3b66",
      ...over,
    });

  it("accepts the issuer-documented USDG and the listed v4 pool with nothing configured", async () => {
    const s = service([listedV4], { stablecoins: [], trustedFactories: [] });
    expect(await s.getNativeUsd()).toBeCloseTo(2500, 6);
    expect(await s.nativeUsdReferencePool()).toBe("0xpv4000000000000000000000000000000000000");
  });

  it("never elects an unlisted v4 pool, whatever depth its last Swap left behind", async () => {
    const s = service([flashV4(), listedV4], { stablecoins: [], trustedFactories: [] });
    expect(await s.getNativeUsd()).toBeCloseTo(2500, 6);
    expect(await s.nativeUsdReferencePool()).toBe("0xpv4000000000000000000000000000000000000");
    // Hooks that happen to equal a trusted factory are still only hooks.
    const hooked = flashV4({ factory: FACTORY });
    expect(await service([hooked], configured).getNativeUsd()).toBeNull();
  });

  it("falls back to a trusted V2/V3 pool, not to another v4 pool, when the listed one is gone", async () => {
    const real = pool("0xpreal00000000000000000000000000000000000");
    const s = service([flashV4(), real], configured);
    expect(await s.getNativeUsd()).toBe(2430);
    expect(await s.nativeUsdReferencePool()).toBe("0xpreal00000000000000000000000000000000000");
  });
});

/**
 * Regression: the memo must be CONTEXT-SAFE, not just depth-keyed.
 *
 * Adversarial review demonstrated that a bare (token, hops) memo reintroduces
 * the cycles `visited` exists to prevent: hub X memoized via its X/B pool,
 * then served while pricing B itself, values B through B's own pool — a
 * constructed graph produced a 100,000x error that passed every guard. The
 * fix records each entry's route dependencies and refuses the hit when the
 * route touches a token the caller has excluded.
 */
describe("PriceService recursion memo — route-dependency safety", () => {
  const W = WETH;
  const X = "0xcccc000000000000000000000000000000000000"; // hub
  const A = "0xaaa3000000000000000000000000000000000000"; // spoke
  const C = "0xaaa4000000000000000000000000000000000000"; // spoke
  const B = "0xbbb2000000000000000000000000000000000000"; // the excluded token

  function mk(address: string, token0: string, token1: string, r0: string, r1: string): Pair {
    return {
      address,
      token0,
      token1,
      factory: "0xfac0000000000000000000000000000000000000",
      createdBlock: 1,
      reserve0: r0,
      reserve1: r1,
      version: "v2",
      sqrtPriceX96: null,
      feeTier: 3000,
      lastBlock: 1,
      lastTs: 1_700_000_000,
    };
  }

  const E18 = 10n ** 18n;
  const pXB = mk("0xpxb0000000000000000000000000000000000000", X, B, (1000n * E18).toString(), (1000000n * E18).toString()); // deep: X's best route
  const pXW = mk("0xpxw0000000000000000000000000000000000000", X, W, (1000n * E18).toString(), (1n * E18).toString()); // thin direct
  const pBW = mk("0xpbw0000000000000000000000000000000000000", B, W, (10n * E18).toString(), (10n * E18).toString()); // B direct = 1
  const pAX = mk("0xpax0000000000000000000000000000000000000", A, X, (1000n * E18).toString(), (1000n * E18).toString());
  const pCX = mk("0xpcx0000000000000000000000000000000000000", C, X, (1000n * E18).toString(), (1000n * E18).toString());

  function cycleHarness() {
    const graph = new Map<string, Pair[]>([
      [A, [pAX]],
      [C, [pCX]],
      [X, [pXB, pXW]],
      [B, [pBW, pXB]],
    ]);
    const listCounts = new Map<string, number>();
    const service = new PriceService(
      {
        listByToken: async (address: string) => {
          listCounts.set(address, (listCounts.get(address) ?? 0) + 1);
          return graph.get(address) ?? [];
        },
      } as never,
      { get: async (address: string) => token(address, "T", 18) } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [], minLiquidityNative: 0 } as never,
    );
    return { service, listCounts };
  }

  it("reuses a hit for a spoke whose exclusions the route does not touch, but recomputes when the route runs through the caller's own pool", async () => {
    const { service, listCounts } = cycleHarness();

    // A: walks X fresh; X's winning route is via the deep X/B pool → deps=[B].
    await service.tokenPriceNative(A);
    expect(listCounts.get(X)).toBe(1);

    // C excludes only {C, X}; the cached route's deps=[B] are untouched → reuse.
    await service.tokenPriceNative(C);
    expect(listCounts.get(X)).toBe(1);

    // B excludes {B}; the cached route runs THROUGH B → the hit must be
    // refused and X re-walked under B's real exclusions (X/B pool skipped).
    const priceB = await service.tokenPriceNative(B);
    expect(listCounts.get(X)).toBe(2);

    // And B's price must be its sane direct-pool value: the fresh X walk
    // (X via thin X/W = 0.001) leaves the B/X route depth 1 vs direct depth 10.
    expect(priceB).toBe(1);
  });

  it("does not cache an unpriceable intermediary (null has no route to vouch for it)", async () => {
    const orphan = "0xdddd000000000000000000000000000000000000";
    const pAO = mk("0xpao0000000000000000000000000000000000000", A, orphan, (1000n * E18).toString(), (1000n * E18).toString());
    const listCounts = new Map<string, number>();
    const graph = new Map<string, Pair[]>([
      [A, [pAO]],
      [C, [mk("0xpco0000000000000000000000000000000000000", C, orphan, (1000n * E18).toString(), (1000n * E18).toString())]],
      [orphan, []], // no route to WETH at all
    ]);
    const service = new PriceService(
      {
        listByToken: async (address: string) => {
          listCounts.set(address, (listCounts.get(address) ?? 0) + 1);
          return graph.get(address) ?? [];
        },
      } as never,
      { get: async (address: string) => token(address, "T", 18) } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [], minLiquidityNative: 0 } as never,
    );

    expect(await service.tokenPriceNative(A)).toBeNull();
    expect(await service.tokenPriceNative(C)).toBeNull();
    // The orphan was walked once per caller — its null was never memoized.
    expect(listCounts.get(orphan)).toBe(2);
  });
});

describe("PriceService.valueSwap with a historical context (refills)", () => {
  /** A service whose CURRENT state must never be consulted. */
  function frozen() {
    return new PriceService(
      {
        listStableCounterparties: async () => {
          throw new Error("a historical valuation must not read the live rate");
        },
        listByToken: async () => {
          throw new Error("a historical valuation must not walk today's pool graph");
        },
      } as never,
      { get: async (address: string) => (address === TOK ? token(TOK, "TOK", 6) : token(address, "WETH", 18)) } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [], minLiquidityNative: 0 } as never,
    );
  }
  // 0.5 WETH in, 1 TOK out against 1 WETH : 2 TOK reserves — on the reserve ratio.
  const swap = [(5n * 10n ** 17n).toString(), "0", "0", "1000000"] as const;

  it("values at the trade's rate, never the live one", async () => {
    const v = await frozen().valueSwap(wethPair(), ...swap, { ethUsd: 2000 });
    expect(v).toEqual({ price: 0.5, priceUsd: 1000, amountNative: 0.5, amountUsd: 1000 });
  });

  it("writes no USD figure when the trade-time rate is unknown", async () => {
    const v = await frozen().valueSwap(wethPair(), ...swap, { ethUsd: null });
    expect(v).toEqual({ price: 0.5, priceUsd: null, amountNative: 0.5, amountUsd: null });
  });

  it("dust-checks against the reserves the caller supplies (the pool at the trade)", async () => {
    const drained = { ...wethPair(), reserve1: (2_000_000n * 10n ** 6n).toString() };
    const v = await frozen().valueSwap(drained, ...swap, { ethUsd: 2000 });
    expect(v.price).toBeNull();
    expect(v.amountUsd).toBe(1000);
  });

  it("gives a non-native pair no native or USD amount instead of routing it through today's graph", async () => {
    const other = { ...wethPair(), token0: "0x6666000000000000000000000000000000000000" };
    const v = await frozen().valueSwap(other, (2n * 10n ** 18n).toString(), "0", "0", "1000000", { ethUsd: 2000 });
    expect(v).toEqual({ price: 0.5, priceUsd: null, amountNative: null, amountUsd: null });
  });
});

describe("PriceService.nativeUsdReferencePool", () => {
  it("names the pool the live rate was derived from, and null when none qualifies", async () => {
    const USDG = "0x5555000000000000000000000000000000000000";
    const nowSec = Math.floor(Date.now() / 1000);
    const mk = (address: string, wethRaw: bigint, usdgRaw: string, lastTs: number): Pair => ({
      address,
      token0: WETH,
      token1: USDG,
      factory: "0xfac0000000000000000000000000000000000000",
      createdBlock: 1,
      reserve0: wethRaw.toString(),
      reserve1: usdgRaw,
      version: "v2",
      sqrtPriceX96: null,
      feeTier: 3000,
      lastBlock: 1,
      lastTs,
    });
    let candidates = [
      mk("0xPDEEP00000000000000000000000000000000000", 99_000n * 10n ** 18n, "183901999000000", nowSec - 28 * 86_400),
      mk("0xPLIVE00000000000000000000000000000000000", 10n * 10n ** 18n, "24300000000", nowSec - 60),
    ];
    const service = new PriceService(
      { listStableCounterparties: async () => candidates } as never,
      {
        get: async (address: string) => (address === USDG ? token(USDG, "USDG", 6) : token(address, "WETH", 18)),
      } as never,
      { wrappedNative: WETH, stablecoins: [USDG], trustedFactories: [FACTORY], minLiquidityNative: 0 } as never,
    );
    expect(await service.nativeUsdReferencePool()).toBe("0xplive00000000000000000000000000000000000");
    candidates = [];
    const fresh = new PriceService(
      { listStableCounterparties: async () => candidates } as never,
      { get: async (address: string) => token(address, "WETH", 18) } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [], minLiquidityNative: 0 } as never,
    );
    expect(await fresh.nativeUsdReferencePool()).toBeNull();
  });
});

/* ---------------------------------------------------------------------------
 * The native/USD reference judged at the trade's block time (b1), and pools
 * quoted in a stablecoin known by address (a1, a1'). Design:
 * batch5/pricing-design.md sections 4, 5 and 7.
 * ------------------------------------------------------------------------- */

const KNOWN_USDG = KNOWN_STABLECOIN_ADDRESSES[0]; // 0x5fc5…: sorts below this file's WETH, above XTOK
const XTOK = "0x1234000000000000000000000000000000000000"; // X/USDG: USDG is token1
const YTOK = "0x7abc000000000000000000000000000000000000"; // USDG/Y: USDG is token0
const S18 = "0x9999000000000000000000000000000000000000"; // an operator-configured 18-decimal stable
const FAKE_USDG = "0x8888000000000000000000000000000000000000"; // only calls itself USDG
const JUNK = "0x2222000000000000000000000000000000000000";
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;

const STABLE_SUITE_TOKENS: Token[] = [
  token(WETH, "WETH", 18),
  token(TOK, "TOK", 6),
  token(KNOWN_USDG, "USDG", 6),
  token(XTOK, "XXX", 18),
  token(YTOK, "YYY", 18),
  token(S18, "XUSD", 18),
  token(FAKE_USDG, "USDG", 6),
  token(JUNK, "JUNK", 18),
];
const suiteToken = async (address: string) => STABLE_SUITE_TOKENS.find((t) => t.address === address);

/** A v2 pool of the fixture factory (trusted wherever a reference is wanted). */
function poolOf(
  address: string,
  token0: string,
  token1: string,
  reserve0: bigint,
  reserve1: bigint,
  over: Partial<Pair> = {},
): Pair {
  return {
    address,
    token0,
    token1,
    factory: FACTORY,
    createdBlock: 1,
    reserve0: reserve0.toString(),
    reserve1: reserve1.toString(),
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 1,
    lastTs: Math.floor(Date.now() / 1000) - 60,
    ...over,
  };
}

/** The native/USD reference: 25,000 USDG against 10 WETH, 2,500 USD per WETH. */
const refPool = (over: Partial<Pair> = {}) =>
  poolOf("0xref0000000000000000000000000000000000000", KNOWN_USDG, WETH, 25_000n * E6, 10n * E18, over);

describe("PriceService native/USD judged at the trade's block time (b1)", () => {
  const WALL_MS = Date.UTC(2026, 9, 7, 12, 0, 0);
  const NOW = WALL_MS / 1000;
  const DAY = 86_400;
  /** 0.5 WETH in, 1 TOK out against wethPair()'s 1 WETH : 2 TOK: on the reserve ratio. */
  const WETH_SWAP = [(5n * 10n ** 17n).toString(), "0", "0", "1000000"] as const;

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A service whose reference last traded at `lastTs`, with the wall clock
   * pinned at WALL_MS. Counts candidate queries (`discover`) and re-reads of
   * the found pools by address (`reread`): one of the two per reading.
   */
  function clockHarness(lastTs: number) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(WALL_MS);
    let ref = refPool({ lastTs });
    let failNext = false;
    const calls = { discover: 0, reread: 0 };
    const service = new PriceService(
      {
        listStableCounterparties: async () => {
          calls.discover += 1;
          if (failNext) {
            failNext = false;
            throw new Error("pairs store unavailable");
          }
          return [ref];
        },
        getMany: async (addresses: string[]) => {
          calls.reread += 1;
          const out = new Map<string, Pair>();
          if (addresses.includes(ref.address)) out.set(ref.address, ref);
          return out;
        },
        listByToken: async () => {
          throw new Error("native/USD and a stable-quoted swap never walk the pool graph");
        },
      } as never,
      { get: suiteToken } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [FACTORY], minLiquidityNative: 0 } as never,
    );
    return {
      service,
      calls,
      readings: () => calls.discover + calls.reread,
      /** The reference trades again: `usdgPerTenWeth` USDG against 10 WETH, at `at`. */
      trade: (usdgPerTenWeth: bigint, at: number) => {
        ref = refPool({ lastTs: at, reserve0: (usdgPerTenWeth * E6).toString() });
      },
      failNextDiscovery: () => {
        failNext = true;
      },
    };
  }

  it("values a catch-up three days behind at the reference its own flushes keep current", async () => {
    const trade = NOW - 3 * DAY;
    const h = clockHarness(trade - 10); // the reference's last stored trade, 10 s earlier
    expect(await h.service.getNativeUsd(trade)).toBe(2500);
    // The wall clock (the API's) finds that reference three days old: no rate.
    expect(await h.service.getNativeUsd()).toBeNull();
  });

  it("leaves a replayed trade unpriced when the reference's state lies two days in its future", async () => {
    const h = clockHarness(NOW - 60);
    expect(await h.service.getNativeUsd(NOW - 60 - 2 * DAY)).toBeNull();
    expect(await h.service.getNativeUsd()).toBe(2500); // the live path is untouched
  });

  it("draws the bounds at one day behind the trade and 900 s ahead of it", async () => {
    const L = NOW - 3 * DAY;
    // A service per probe: probes a second apart would share one reading.
    expect(await clockHarness(L).service.getNativeUsd(L + DAY)).toBe(2500);
    expect(await clockHarness(L).service.getNativeUsd(L + DAY + 1)).toBeNull();
    expect(await clockHarness(L).service.getNativeUsd(L - 900)).toBe(2500);
    expect(await clockHarness(L).service.getNativeUsd(L - 901)).toBeNull();
  });

  it("keeps the live path as it was: the wall clock, one reading per 15 s", async () => {
    const h = clockHarness(NOW - 60);
    expect(await h.service.getNativeUsd()).toBe(2500);
    expect(await h.service.getNativeUsd(NOW - 5)).toBe(2500); // the live tail, seconds behind
    expect(await h.service.nativeUsdReferencePool()).toBe("0xref0000000000000000000000000000000000000");
    expect(h.readings()).toBe(1);
    vi.setSystemTime(WALL_MS + 14_999);
    await h.service.getNativeUsd();
    expect(h.readings()).toBe(1);
    vi.setSystemTime(WALL_MS + 15_000);
    await h.service.getNativeUsd();
    expect(h.calls).toEqual({ discover: 2, reread: 0 }); // the candidate query keeps its cadence
  });

  it("keys a reading by chain time too, and a new one reads the reference as stored now", async () => {
    const t = NOW - 3 * DAY;
    const h = clockHarness(t - 10);
    expect(await h.service.getNativeUsd(t)).toBe(2500);
    expect(await h.service.getNativeUsd(t + 60)).toBe(2500); // within 60 s: the same reading
    expect(h.readings()).toBe(1);
    // The catch-up flushes on, and the reference's stored state moves with it.
    h.trade(26_000n, t + 50);
    expect(await h.service.getNativeUsd(t + 61)).toBe(2600);
    expect(await h.service.getNativeUsd(t + 30)).toBe(2600); // the newest valid reading serves
    expect(h.calls).toEqual({ discover: 1, reread: 1 });
  });

  it("keeps the live tail's and a gap replay's readings apart instead of recomputing at every switch", async () => {
    const h = clockHarness(NOW - 60);
    for (let i = 0; i < 20; i++) {
      expect(await h.service.getNativeUsd(NOW - 30 + i)).toBe(2500); // live
      expect(await h.service.getNativeUsd(NOW - 5 * DAY + i)).toBeNull(); // replayed
    }
    expect(h.readings()).toBe(2);
  });

  it("keeps a null reading whose reference lies ahead, so a replayed range pays one reading rather than one per swap", async () => {
    const h = clockHarness(NOW - 60);
    for (let i = 0; i < 60; i++) expect(await h.service.getNativeUsd(NOW - 2 * DAY + i)).toBeNull();
    expect(h.readings()).toBe(1);
  });

  it("prices the window after a skip-ahead past a day as soon as the reference's first new trade is stored", async () => {
    // The reference last traded six days ago, before the range the live tail skipped.
    const h = clockHarness(NOW - 6 * DAY);
    // Window 1 of the warmup, 40 s behind the wall clock: no rate, rightly, at either clock.
    expect(await h.service.getNativeUsd(NOW - 40)).toBeNull();
    expect(await h.service.getNativeUsd()).toBeNull();
    // Window 1's flush stores the reference's first trade after the gap.
    h.trade(25_000n, NOW - 39);
    // The same block time again (the next window can start inside the same second).
    expect(await h.service.getNativeUsd(NOW - 40)).toBe(2500);
    // Window 2, ten chain seconds and one wall second later, and the wall clock with it.
    vi.setSystemTime(WALL_MS + 1_000);
    expect(await h.service.getNativeUsd(NOW - 30)).toBe(2500);
    expect(await h.service.getNativeUsd()).toBe(2500);
    expect(await h.service.nativeUsdReferencePool()).toBe("0xref0000000000000000000000000000000000000");
  });

  it("keeps a wall-clock null whose reference is a day old for its own second, and reads again the next", async () => {
    // A catch-up three days behind: the wall clock finds no reference for its whole length.
    const h = clockHarness(NOW - 3 * DAY - 10);
    for (let i = 0; i < 50; i++) expect(await h.service.getNativeUsd()).toBeNull();
    expect(h.readings()).toBe(1);
    // The catch-up reaches the tip: the reference's latest stored trade is current again.
    h.trade(25_000n, NOW - 5);
    expect(await h.service.getNativeUsd()).toBeNull(); // still the same second
    vi.setSystemTime(WALL_MS + 1_000);
    expect(await h.service.getNativeUsd()).toBe(2500);
    expect(await h.service.nativeUsdReferencePool()).toBe("0xref0000000000000000000000000000000000000");
  });

  it("never serves a trade-time caller a null whose reference only aged out", async () => {
    const h = clockHarness(NOW - 3 * DAY - 10);
    expect(await h.service.getNativeUsd()).toBeNull();
    h.trade(25_000n, NOW - 20);
    // The live tail, 15 s behind the wall clock, inside that null's clock slack.
    expect(await h.service.getNativeUsd(NOW - 15)).toBe(2500);
  });

  it("names the reference fresh at the newest trade time asked for when the wall clock finds none", async () => {
    const trade = NOW - 3 * DAY;
    const h = clockHarness(trade - 10); // a catch-up three days behind
    expect(await h.service.nativeUsdReferencePool()).toBeNull();
    expect(await h.service.nativeUsdReferencePool(trade)).toBe("0xref0000000000000000000000000000000000000");
    // Nothing fresh at that time either: still none.
    expect(await clockHarness(trade - 2 * DAY).service.nativeUsdReferencePool(trade)).toBeNull();
  });

  it("names the reference at its own latest stored trade for an older time while the whole store is more than a day behind the wall clock", async () => {
    // The node froze, or resyncs, two days back: the live tail sits at its
    // head, and the reference's latest stored trade with it. A replay drains
    // a range older than that head, as it did on 09-15..09-22: the wall clock
    // finds the reference too old, and the replayed trade's own time finds it
    // more than 900 s ahead, so the swap waits for its own time's rate.
    const head = NOW - 2 * DAY;
    const h = clockHarness(head);
    expect(await h.service.nativeUsdReferencePool()).toBeNull();
    expect(await h.service.valueSwap(wethPair(), ...WETH_SWAP, undefined, head - DAY)).toMatchObject({
      amountUsd: null,
      rateDeferred: { kind: "native", priceUsd: true },
    });
    expect(await h.service.nativeUsdReferencePool(head - DAY)).toBe("0xref0000000000000000000000000000000000000");
    expect(await clockHarness(head).service.nativeUsdReferencePool(head - 901)).toBe(
      "0xref0000000000000000000000000000000000000",
    );
    // The live tail at that head still finds it at its own time.
    expect(await clockHarness(head).service.getNativeUsd(head + 5)).toBe(2500);
  });

  it("judges the reference at the store's latest state by the wall clock's liveness rule: a deep pool dead a day before it is not named", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(WALL_MS);
    const head = NOW - 2 * DAY;
    // 400 WETH deep at 2,500, but its last trade came more than a day before the head's.
    const deep = poolOf("0xpdeep".padEnd(42, "0"), KNOWN_USDG, WETH, 1_000_000n * E6, 400n * E18, { lastTs: head - DAY - 1 });
    const pools = [deep, refPool({ lastTs: head })];
    const service = new PriceService(
      {
        listStableCounterparties: async () => pools,
        getMany: async (addresses: string[]) =>
          new Map(pools.filter((p) => addresses.includes(p.address)).map((p) => [p.address, p])),
      } as never,
      { get: suiteToken } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [FACTORY], minLiquidityNative: 0 } as never,
    );
    // A replay from before both pools' latest trades: both lie ahead of it.
    expect(await service.nativeUsdReferencePool(head - 3 * DAY)).toBe("0xref0000000000000000000000000000000000000");
  });

  it("judges the store's latest state over the read that found it, though the live tail stores a newer reference trade meanwhile", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(WALL_MS);
    // Each read finds the reference 1,000 s of chain time further on.
    let lastTs = NOW - 2 * DAY;
    const read = () => {
      const p = refPool({ lastTs });
      lastTs += 1_000;
      return p;
    };
    const service = new PriceService(
      {
        listStableCounterparties: async () => [read()],
        getMany: async () => {
          const p = read();
          return new Map([[p.address, p]]);
        },
      } as never,
      { get: suiteToken } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [FACTORY], minLiquidityNative: 0 } as never,
    );
    expect(await service.nativeUsdReferencePool(NOW - 3 * DAY)).toBe("0xref0000000000000000000000000000000000000");
  });

  it("keeps the wall clock's reference for a refill of an old trade, whose own time lies more than 900 s behind it", async () => {
    const h = clockHarness(NOW - 60);
    expect(await h.service.nativeUsdReferencePool(NOW - 5 * DAY)).toBe("0xref0000000000000000000000000000000000000");
  });

  it("does not keep a failed reading: the next caller retries", async () => {
    const h = clockHarness(NOW - 60);
    h.failNextDiscovery();
    await expect(h.service.getNativeUsd()).rejects.toThrow("pairs store unavailable");
    expect(await h.service.getNativeUsd()).toBe(2500);
  });

  it("judges a missing or non-positive trade time at the wall clock", async () => {
    const h = clockHarness(NOW - 3 * DAY); // stale against the wall clock
    expect(await h.service.getNativeUsd(0)).toBeNull();
    expect(await h.service.getNativeUsd(Number.NaN)).toBeNull();
    expect(await h.service.getNativeUsd(NOW - 3 * DAY + 5)).toBe(2500);
  });

  it("values a swap at its block time: a catch-up keeps its USD, a replay of an old range waits for its own time's rate", async () => {
    const trade = NOW - 3 * DAY;
    const h = clockHarness(trade - 10);
    expect(await h.service.valueSwap(wethPair(), ...WETH_SWAP, undefined, trade)).toEqual({
      price: 0.5,
      priceUsd: 1250,
      amountNative: 0.5,
      amountUsd: 1250,
    });
    // Without the block time the same swap is judged at the wall clock: the
    // 09-15..09-19 hole, every USD figure NULL.
    expect(await h.service.valueSwap(wethPair(), ...WETH_SWAP)).toEqual({
      price: 0.5,
      priceUsd: null,
      amountNative: 0.5,
      amountUsd: null,
    });

    // A replay: no current reading is its rate, so the USD figures are left
    // for the caller to complete at the trade's own (b1').
    const live = clockHarness(NOW - 60);
    expect(await live.service.valueSwap(wethPair(), ...WETH_SWAP, undefined, NOW - 2 * DAY)).toEqual({
      price: 0.5,
      priceUsd: null,
      amountNative: 0.5,
      amountUsd: null,
      rateDeferred: { kind: "native", priceUsd: true },
    });
  });
});

/** 10,000 X against 25,000 USDG: 2.5 USDG per X. */
const xUsdg = () => poolOf("0xpxu0000000000000000000000000000000000000", XTOK, KNOWN_USDG, 10_000n * E18, 25_000n * E6);
/** 25,000 USDG against 5,000 Y: 0.2 Y per USDG. */
const usdgY = () => poolOf("0xpuy0000000000000000000000000000000000000", KNOWN_USDG, YTOK, 25_000n * E6, 5_000n * E18);
/** X/USDG: 250 USDG in, 100 X out, on the pool's 2.5. */
const BUY_X = ["0", (250n * E6).toString(), (100n * E18).toString(), "0"] as const;

/**
 * A PriceService over `graph` (what listByToken walks) and `reference` (what the
 * stable-anchored query finds; null = no native/USD rate). Counts walks per token.
 */
function stableHarness(
  opts: { graph?: Pair[]; reference?: Pair[] | null; stablecoins?: string[]; minLiquidityNative?: number } = {},
) {
  const graph = opts.graph ?? [];
  const reference = opts.reference === undefined ? [refPool()] : (opts.reference ?? []);
  const walked = new Map<string, number>();
  const service = new PriceService(
    {
      listByToken: async (address: string) => {
        walked.set(address, (walked.get(address) ?? 0) + 1);
        return graph.filter((p) => p.token0 === address || p.token1 === address);
      },
      listStableCounterparties: async () => reference,
      getMany: async (addresses: string[]) =>
        new Map(reference.filter((p) => addresses.includes(p.address)).map((p) => [p.address, p])),
    } as never,
    { get: suiteToken } as never,
    {
      wrappedNative: WETH,
      stablecoins: opts.stablecoins ?? [],
      trustedFactories: [FACTORY],
      minLiquidityNative: opts.minLiquidityNative ?? 0,
    } as never,
  );
  return { service, walked };
}

/** USDG's junk: a pool claiming one USDG costs 1e8 JUNK, with JUNK at 0.001 WETH. */
const junkGraph = () => [
  poolOf("0xpjw0000000000000000000000000000000000000", JUNK, WETH, 1_000_000n * E18, 1_000n * E18),
  poolOf("0xpju0000000000000000000000000000000000000", JUNK, KNOWN_USDG, 10n ** 12n * E18, 10_000n * E6),
  refPool(),
];

describe("PriceService.valueSwap on a pool quoted in a stablecoin known by address (a1)", () => {
  it("values X/USDG from the USDG leg: USD is the leg, priceUsd is USDG per X, native is the leg over the rate", async () => {
    const { service, walked } = stableHarness({ graph: [xUsdg()] });
    expect(await service.valueSwap(xUsdg(), ...BUY_X)).toEqual({
      price: 2.5,
      priceUsd: 2.5,
      amountNative: 0.1,
      amountUsd: 250,
    });
    expect(walked.size).toBe(0); // neither side is routed through the pool graph
  });

  it("gives USDG/Y (USDG = token0) the leg's USD but no priceUsd: the base there is USDG itself", async () => {
    const { service } = stableHarness();
    // 20 Y in, 100 USDG out.
    const v = await service.valueSwap(usdgY(), "0", (20n * E18).toString(), (100n * E6).toString(), "0");
    expect(v).toEqual({ price: 0.2, priceUsd: null, amountNative: 0.04, amountUsd: 100 });
  });

  it("gives a token that only calls itself USDG nothing new: it is walked like any other token", async () => {
    const xFake = poolOf("0xpxf0000000000000000000000000000000000000", XTOK, FAKE_USDG, 10_000n * E18, 25_000n * E6);
    const { service, walked } = stableHarness({ graph: [xFake] });
    // No route to WETH from either side, so no USD figure is invented.
    expect(await service.valueSwap(xFake, ...BUY_X)).toEqual({
      price: 2.5,
      priceUsd: null,
      amountNative: null,
      amountUsd: null,
    });
    expect(walked.get(FAKE_USDG)).toBeGreaterThan(0);
  });

  it("reads a configured 18-decimal stable's leg at its own decimals", async () => {
    const xS18 = poolOf("0xpxs0000000000000000000000000000000000000", XTOK, S18, 10_000n * E18, 25_000n * E18);
    const { service } = stableHarness({ stablecoins: [S18] });
    const v = await service.valueSwap(xS18, "0", (250n * E18).toString(), (100n * E18).toString(), "0");
    expect(v).toEqual({ price: 2.5, priceUsd: 2.5, amountNative: 0.1, amountUsd: 250 });
  });

  it("quotes in token1 when both sides are stables known by address", async () => {
    const usdgS18 = poolOf(
      "0xpus0000000000000000000000000000000000000",
      KNOWN_USDG,
      S18,
      1_000_000n * E6,
      1_000_000n * E18,
    );
    const { service } = stableHarness({ stablecoins: [S18] });
    // 1,000 USDG in, 999 S18 out.
    const v = await service.valueSwap(usdgS18, (1_000n * E6).toString(), "0", "0", (999n * E18).toString());
    expect(v).toEqual({ price: 0.999, priceUsd: 0.999, amountNative: 999 / 2500, amountUsd: 999 });
  });

  it("keeps the leg's USD and price without a native/USD rate; only amountNative needs one", async () => {
    const { service } = stableHarness({ reference: null });
    expect(await service.valueSwap(xUsdg(), ...BUY_X)).toEqual({
      price: 2.5,
      priceUsd: 2.5,
      amountNative: null,
      amountUsd: 250,
    });
  });

  it("values a replay of an old range from the leg, and prices it only against the pool as the trade met it", async () => {
    // The reference traded a minute ago, two days after this swap (b1): no rate for it.
    const { service } = stableHarness();
    const replayed = Math.floor(Date.now() / 1000) - 2 * 86_400;
    // A gap replay is handed today's pool row, stored two days after the trade:
    // the 50x check has nothing from the trade's time to judge the price by.
    // The native amount waits for the trade's own rate (b1').
    expect(await service.valueSwap(xUsdg(), ...BUY_X, undefined, replayed)).toEqual({
      price: 2.5,
      priceUsd: null,
      amountNative: null,
      amountUsd: 250,
      rateDeferred: { kind: "stable" },
    });
    // A row stored no more than 900 s after the trade is still the pool it met.
    const storedAt = (lastTs: number) => ({ ...xUsdg(), lastTs });
    expect((await service.valueSwap(storedAt(replayed + 900), ...BUY_X, undefined, replayed)).priceUsd).toBe(2.5);
    expect((await service.valueSwap(storedAt(replayed + 901), ...BUY_X, undefined, replayed)).priceUsd).toBeNull();
  });

  it("values a refill from the leg and the trade's own rate, never the live state", async () => {
    const frozen = new PriceService(
      {
        listStableCounterparties: async () => {
          throw new Error("a refill must not read the live rate");
        },
        listByToken: async () => {
          throw new Error("a refill must not walk today's pool graph");
        },
      } as never,
      { get: suiteToken } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [], minLiquidityNative: 0 } as never,
    );
    expect(await frozen.valueSwap(xUsdg(), ...BUY_X, { ethUsd: 2000 })).toEqual({
      price: 2.5,
      priceUsd: 2.5,
      amountNative: 0.125,
      amountUsd: 250,
    });
    expect(await frozen.valueSwap(xUsdg(), ...BUY_X, { ethUsd: null })).toEqual({
      price: 2.5,
      priceUsd: 2.5,
      amountNative: null,
      amountUsd: 250,
    });
    // The band runs against the reserves the caller supplies (the pool at the trade).
    const atTrade = { ...xUsdg(), reserve1: (25n * E6).toString() }; // 0.0025 USDG per X then
    expect(await frozen.valueSwap(atTrade, ...BUY_X, { ethUsd: 2000 })).toMatchObject({
      priceUsd: null,
      amountUsd: 250,
    });
  });

  it("prices nothing from a zero leg, but still reports the USD that moved", async () => {
    const { service } = stableHarness();
    // Only USDG moved: there is no base amount to price against.
    expect(await service.valueSwap(xUsdg(), "0", (250n * E6).toString(), "0", "0")).toEqual({
      price: null,
      priceUsd: null,
      amountNative: 0.1,
      amountUsd: 250,
    });
    // Only X moved: a $0 print would read as a crash to zero downstream.
    expect(await service.valueSwap(xUsdg(), (100n * E18).toString(), "0", "0", "0")).toEqual({
      price: 0,
      priceUsd: null,
      amountNative: 0,
      amountUsd: 0,
    });
  });

  it("drops a priceUsd 100x off the pool's reserve ratio and keeps the leg's USD", async () => {
    const { service } = stableHarness();
    // 25,000 USDG for 100 X: 250 USDG per X against a pool at 2.5.
    const v = await service.valueSwap(xUsdg(), "0", (25_000n * E6).toString(), (100n * E18).toString(), "0");
    expect(v).toEqual({ price: 250, priceUsd: null, amountNative: 10, amountUsd: 25_000 });
  });

  it("values a v2 swap that sends the stable both in and out at the net leg, not the round trip", async () => {
    // 1,000,000 X against 2,500,000 USDG: 2.5 USDG per X.
    const deep = poolOf("0xpxd0000000000000000000000000000000000000", XTOK, KNOWN_USDG, 1_000_000n * E18, 2_500_000n * E6);
    const { service } = stableHarness();
    // A sell of 4,000 X that borrows 255,000 USDG from the pair and pays 245,000
    // back in its callback: the trader took 10,000 USDG. Summed, the legs read
    // as a $500,000 sale at 125 USDG per X, inside the 50x band.
    const sell = await service.valueSwap(
      deep,
      (4_000n * E18).toString(),
      (245_000n * E6).toString(),
      "0",
      (255_000n * E6).toString(),
    );
    expect(sell).toEqual({ price: 2.5, priceUsd: 2.5, amountNative: 4, amountUsd: 10_000 });
    // A bare flash loan of 1,000,000 USDG, repaid with its fee: no X moved, so
    // no price, and the only USD that changed hands is the fee.
    const loan = await service.valueSwap(deep, "0", (1_003_000n * E6).toString(), "0", (1_000_000n * E6).toString());
    expect(loan).toEqual({ price: null, priceUsd: null, amountNative: 1.2, amountUsd: 3_000 });
  });

  it("leaves a stable whose token row is not indexed yet unpriced rather than read it at 18 decimals", async () => {
    const service = new PriceService(
      { listStableCounterparties: async () => [refPool()], listByToken: async () => [] } as never,
      { get: async (address: string) => (address === KNOWN_USDG ? undefined : suiteToken(address)) } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [FACTORY], minLiquidityNative: 0 } as never,
    );
    expect(await service.valueSwap(xUsdg(), ...BUY_X)).toMatchObject({
      priceUsd: null,
      amountNative: null,
      amountUsd: null,
    });
  });

  it("never walks USDG: the junk deep route that wins the walk for a counterfeit no longer prices the leg", async () => {
    // The same junk shape around a token that only calls itself USDG.
    const junkFake = poolOf("0xpjf0000000000000000000000000000000000000", JUNK, FAKE_USDG, 10n ** 12n * E18, 10_000n * E6);
    const fakeWeth = poolOf("0xpfw0000000000000000000000000000000000000", FAKE_USDG, WETH, 25_000n * E6, 10n * E18);
    const xFake = poolOf("0xpxf0000000000000000000000000000000000000", XTOK, FAKE_USDG, 10_000n * E18, 25_000n * E6);
    const { service, walked } = stableHarness({ graph: [...junkGraph(), junkFake, fakeWeth, xUsdg(), xFake] });

    // The deepest-route rule elects the junk: 1e5 WETH for a "dollar", which is
    // how USDG's own leg used to be priced (one 13.68-USDG buy stored at $16.9B).
    expect(await service.tokenPriceNative(FAKE_USDG)).toBeCloseTo(1e5, 6);
    const fakeValued = await service.valueSwap(xFake, ...BUY_X);
    expect(fakeValued.amountUsd! / (250 * 1e5 * 2500)).toBeCloseTo(1, 9);

    expect(await service.valueSwap(xUsdg(), ...BUY_X)).toEqual({
      price: 2.5,
      priceUsd: 2.5,
      amountNative: 0.1,
      amountUsd: 250,
    });
    expect(walked.has(KNOWN_USDG)).toBe(false);
  });
});

describe("PriceService route walk: a stablecoin known by address ends a route the way WETH does (a1')", () => {
  it("prices USDG at exactly 1 / native-USD without listing its pools, and null without a rate", async () => {
    const { service, walked } = stableHarness({ graph: junkGraph() });
    expect(await service.tokenPriceNative(KNOWN_USDG)).toBe(1 / 2500);
    // Any casing of the documented address.
    expect(await service.tokenPriceUsd("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168")).toBeCloseTo(1, 12);
    expect(walked.has(KNOWN_USDG)).toBe(false);

    const { service: noRate } = stableHarness({ graph: junkGraph(), reference: null });
    expect(await noRate.tokenPriceNative(KNOWN_USDG)).toBeNull();
  });

  it("prices a token through its USDG pool at that pool's honest depth, junk on USDG notwithstanding", async () => {
    const { service, walked } = stableHarness({ graph: [...junkGraph(), xUsdg()] });
    // 2.5 USDG per X at 1/2,500 WETH per USDG. Walking USDG instead elected the
    // junk route and priced X at 2.5e5 WETH.
    expect(await service.tokenPriceNative(XTOK)).toBeCloseTo(0.001, 12);
    expect(walked.has(KNOWN_USDG)).toBe(false);
  });

  it("ends a route at USDG with no hops left, as it would at WETH", async () => {
    // A → B → C → USDG: the third pool is reached with no hops to spend.
    const A = "0xa100000000000000000000000000000000000000";
    const B = "0xb100000000000000000000000000000000000000";
    const C = "0xc100000000000000000000000000000000000000";
    const graph = [
      poolOf("0xpab0000000000000000000000000000000000000", A, B, 1_000n * E18, 1_000n * E18),
      poolOf("0xpbc0000000000000000000000000000000000000", B, C, 1_000n * E18, 1_000n * E18),
      poolOf("0xpuc0000000000000000000000000000000000000", KNOWN_USDG, C, 1_000n * E6, 1_000n * E18),
    ];
    const { service, walked } = stableHarness({ graph });
    expect(await service.tokenPriceNative(A)).toBeCloseTo(1 / 2500, 15);
    expect(walked.has(KNOWN_USDG)).toBe(false);
  });

  it("values a USDG pool's liquidity from its reserves at the reference rate", async () => {
    const { service } = stableHarness({ graph: [...junkGraph(), xUsdg()] });
    // 10,000 X at 0.001 WETH plus 25,000 USDG at 0.0004 WETH: 20 WETH, $50,000.
    const liq = await service.pairLiquidity(xUsdg());
    expect(liq.native).toBeCloseTo(20, 9);
    expect(liq.usd).toBeCloseTo(50_000, 6);
  });

  it("prices a USDG pool's USDG side at exactly 1 / native-USD, whatever route the other token's walk elects", async () => {
    // X's and Y's deepest routes are junk: 1e9 JUNK at 0.001 WETH against
    // 10,000 X (or 5,000 Y) "prices" X at 100 WETH and Y at 200, 1e6 WETH deep.
    // Read as this pool's ratio times that price, USDG was worth 40 WETH
    // ($100,000) on either pool, and each pool held $2.5B.
    const xJunk = poolOf("0xpxj0000000000000000000000000000000000000", XTOK, JUNK, 10_000n * E18, 1_000_000_000n * E18);
    const yJunk = poolOf("0xpyj0000000000000000000000000000000000000", JUNK, YTOK, 1_000_000_000n * E18, 5_000n * E18);
    const { service } = stableHarness({ graph: [...junkGraph(), xJunk, yJunk, xUsdg(), usdgY()] });
    expect(await service.tokenPriceNative(XTOK)).toBeCloseTo(100, 9);
    expect(await service.tokenPriceNative(YTOK)).toBeCloseTo(200, 9);
    for (const pool of [xUsdg(), usdgY()]) {
      expect(await service.spotPriceNativeFromPair(pool, KNOWN_USDG)).toBe(1 / 2500);
      // 25,000 USDG at 0.0004 WETH, and the other side at this pool's ratio: 20 WETH, $50,000.
      const liq = await service.pairLiquidity(pool);
      expect(liq.native).toBeCloseTo(20, 9);
      expect(liq.usd).toBeCloseTo(50_000, 6);
    }
    // USDG is USDG/Y's base, so that pair's own price is USDG's.
    expect(await service.spotPriceUsdFromPair(usdgY(), KNOWN_USDG)).toBeCloseTo(1, 12);
  });

  it("keeps a WETH/USDG pool's own ratio for its USDG side, and holds the USDG side to the depth floor", async () => {
    // A WETH/USDG pool at 2,000 USD per WETH beside the 2,500 reference: its own price, as before.
    const offRef = poolOf("0xpwu0000000000000000000000000000000000000", KNOWN_USDG, WETH, 2_000n * E6, 1n * E18);
    expect(await stableHarness().service.spotPriceNativeFromPair(offRef, KNOWN_USDG)).toBe(1 / 2000);
    // 0.4 X against 1 USDG is 0.0004 WETH deep, under a 0.001 floor: neither side is priced.
    const tiny = poolOf("0xpxt0000000000000000000000000000000000000", XTOK, KNOWN_USDG, 4n * 10n ** 17n, 1n * E6);
    const { service } = stableHarness({ graph: [tiny], minLiquidityNative: 0.001 });
    expect(await service.spotPriceNativeFromPair(tiny, KNOWN_USDG)).toBeNull();
    expect(await service.spotPriceNativeFromPair(tiny, XTOK)).toBeNull();
    expect(await service.pairLiquidity(tiny)).toEqual({ native: null, usd: null });
  });
});

describe("PriceService.valueSwap on a pool with neither WETH nor a stable, in a catch-up more than a day behind", () => {
  const ZTOK = "0x3333000000000000000000000000000000000000";
  const DAY = 86_400;
  /**
   * Z's deepest route is its USDG pool (1 USDG per Z, 40 WETH deep); its next
   * one is junk (a JUNK pool claiming 20 WETH per Z, 20 WETH deep). The swap is
   * on X/Z, so its native amount comes from the walk's price of Z.
   */
  function catchUp(refLastTs: number) {
    const graph = [
      poolOf("0xpzu0000000000000000000000000000000000000", ZTOK, KNOWN_USDG, 100_000n * E18, 100_000n * E6),
      poolOf("0xpjw0000000000000000000000000000000000000", JUNK, WETH, 1_000_000n * E18, 1_000n * E18),
      poolOf("0xpjz0000000000000000000000000000000000000", JUNK, ZTOK, 20_000n * E18, 1n * E18),
    ];
    const tokens = [...STABLE_SUITE_TOKENS, token(ZTOK, "ZZZ", 18)];
    const reference = [refPool({ lastTs: refLastTs })];
    return new PriceService(
      {
        listByToken: async (address: string) => graph.filter((p) => p.token0 === address || p.token1 === address),
        listStableCounterparties: async () => reference,
        getMany: async () => new Map(reference.map((p) => [p.address, p])),
      } as never,
      { get: async (address: string) => tokens.find((t) => t.address === address) } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [FACTORY], minLiquidityNative: 0 } as never,
    );
  }
  const xZ = poolOf("0xpxz0000000000000000000000000000000000000", XTOK, ZTOK, 1_000_000n * E18, 1_000_000n * E18);
  /** 100 Z in, 100 X out: a $100 trade at Z's honest $1. */
  const SWAP = ["0", (100n * E18).toString(), (100n * E18).toString(), "0"] as const;

  it("values the swap through Z's USDG route when both clocks find the reference", async () => {
    const now = Math.floor(Date.now() / 1000);
    const v = await catchUp(now - 60).valueSwap(xZ, ...SWAP, undefined, now - 5);
    expect(v.amountNative).toBeCloseTo(0.04, 12);
    expect(v.amountUsd).toBeCloseTo(100, 9);
  });

  it("stores no native or USD amount when only the trade's clock finds the reference", async () => {
    // The walk prices USDG at the wall-clock rate, which a catch-up three days
    // behind does not have, so it fell to the junk route: 2,000 WETH, $5,000,000.
    const trade = Math.floor(Date.now() / 1000) - 3 * DAY;
    expect(await catchUp(trade - 10).valueSwap(xZ, ...SWAP, undefined, trade)).toEqual({
      price: 1,
      priceUsd: null,
      amountNative: null,
      amountUsd: null,
    });
  });
});

/* ---------------------------------------------------------------------------
 * A gap replay of an old range: the native/USD reference's stored state lies
 * in the trade's future, so no reading is the trade's rate. The figures that
 * need one are left for the caller to complete at the trade's own rate
 * (pricing design b1', section 5).
 * ------------------------------------------------------------------------- */

describe("PriceService.valueSwap on a gap replay of an old range leaves the rate to the trade's own (b1')", () => {
  const NOW = Math.floor(Date.now() / 1000);
  const DAY = 86_400;
  /** Two days before the reference's latest stored trade. */
  const REPLAYED = NOW - 2 * DAY;
  /** 0.5 WETH in, 1 TOK out against wethPair()'s 1 WETH : 2 TOK: on the reserve ratio. */
  const WETH_SWAP = [(5n * 10n ** 17n).toString(), "0", "0", "1000000"] as const;
  /** 25,123.456789 USDG against 10 WETH: a rate with a long mantissa, for the parity checks. */
  const ODD_USDG = 25_123_456_789n;

  /** A service whose reference last traded at `refTs`, a minute ago by default. */
  function service(refTs = NOW - 60, usdgRaw = ODD_USDG) {
    const ref = refPool({ lastTs: refTs, reserve0: usdgRaw.toString() });
    return new PriceService(
      {
        listStableCounterparties: async () => [ref],
        getMany: async (addresses: string[]) =>
          new Map(addresses.includes(ref.address) ? [[ref.address, ref] as const] : []),
        listByToken: async () => [],
      } as never,
      { get: suiteToken } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [FACTORY], minLiquidityNative: 0 } as never,
    );
  }

  it("leaves a replayed WETH-pool swap's USD unset, and completed at a rate it stores what the live path stores at that rate", async () => {
    const s = service();
    const replayed = await s.valueSwap(wethPair(), ...WETH_SWAP, undefined, REPLAYED);
    expect(replayed).toStrictEqual({
      price: 0.5,
      priceUsd: null,
      amountNative: 0.5,
      amountUsd: null,
      rateDeferred: { kind: "native", priceUsd: true },
    });
    // The live tail, 30 s behind, at the reference's own rate.
    const rate = await s.getNativeUsd(NOW - 30);
    expect(rate).toBeCloseTo(2_512.3456789, 9);
    const live = await s.valueSwap(wethPair(), ...WETH_SWAP, undefined, NOW - 30);
    const completed = valuationAtRate(replayed, rate);
    expect(completed).toStrictEqual(live);
    expect(completed.priceUsd).toBe(live.priceUsd);
    expect(completed.amountUsd).toBe(live.amountUsd);
  });

  it("defers only when the reference lies ahead, never for the live tail, a catch-up or a refill", async () => {
    const plain = { price: 0.5, priceUsd: null, amountNative: 0.5, amountUsd: null };
    // A reference that merely aged out (a catch-up's first window after a
    // skip-ahead past a day) keeps b1's answer: nothing deferred.
    expect(await service(NOW - 3 * DAY).valueSwap(wethPair(), ...WETH_SWAP, undefined, NOW - 3_600)).toStrictEqual(plain);
    // A catch-up three days behind, at the reference its own flushes keep current.
    const catchUp = await service(REPLAYED - 10).valueSwap(wethPair(), ...WETH_SWAP, undefined, REPLAYED);
    expect(catchUp.rateDeferred).toBeUndefined();
    expect(catchUp.amountUsd).toBeCloseTo(1_256.17283945, 6);
    // The live tail and the wall clock.
    expect((await service().valueSwap(wethPair(), ...WETH_SWAP, undefined, NOW - 30)).rateDeferred).toBeUndefined();
    expect((await service().valueSwap(wethPair(), ...WETH_SWAP)).rateDeferred).toBeUndefined();
    // A refill brings its own rate, or its own null, whatever the reference.
    expect(await service().valueSwap(wethPair(), ...WETH_SWAP, { ethUsd: 2_000 }, REPLAYED)).toStrictEqual({
      price: 0.5,
      priceUsd: 1_000,
      amountNative: 0.5,
      amountUsd: 1_000,
    });
    expect(await service().valueSwap(wethPair(), ...WETH_SWAP, { ethUsd: null }, REPLAYED)).toStrictEqual(plain);
    // A missing or zero block time is judged at the wall clock and never waits
    // for a trade's rate, even with the reference stored ahead of that clock.
    const skewed = service(NOW + 2 * DAY);
    expect(await skewed.valueSwap(wethPair(), ...WETH_SWAP, undefined, 0)).toStrictEqual(plain);
    expect(await skewed.valueSwap(wethPair(), ...WETH_SWAP)).toStrictEqual(plain);
  });

  /** A service over several trusted WETH/USDG candidates, as the stable-anchored query finds them. */
  function servicePools(pools: readonly Pair[]) {
    return new PriceService(
      {
        listStableCounterparties: async () => pools,
        getMany: async (addresses: string[]) =>
          new Map(pools.filter((p) => addresses.includes(p.address)).map((p) => [p.address, p] as const)),
        listByToken: async () => [],
      } as never,
      { get: suiteToken } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [FACTORY], minLiquidityNative: 0 } as never,
    );
  }
  /** A thin trusted WETH/USDG pool: 0.5 WETH against `usdg` USDG, last stored at `lastTs`. */
  const thinPool = (lastTs: number, usdg = 1_500n) =>
    poolOf("0xpthin".padEnd(42, "0"), KNOWN_USDG, WETH, usdg * E6, E18 / 2n, { lastTs });

  it("waits for the trade's own rate when the deepest trusted pool lies ahead, though a shallower one is fresh at its time", async () => {
    // A thin pool quiet since before the replayed trade holds the only state
    // fresh at the trade's time. Its last price, an hour stale or pushed
    // anywhere in the band and left, is not the rate the trade met.
    for (const [tradeTs, usdg] of [
      [REPLAYED, 1_500n], // 3,000 USD per WETH, an hour before a trade two days back
      [REPLAYED, 20_000n], // pushed to 40,000
      [NOW - 3_600, 1_500n], // a skip the replayer drains an hour late
    ] as const) {
      const s = servicePools([refPool({ lastTs: NOW - 60, reserve0: ODD_USDG.toString() }), thinPool(tradeTs - 3_600, usdg)]);
      expect(await s.getNativeUsd(tradeTs)).toBeNull();
      expect(await s.valueSwap(wethPair(), ...WETH_SWAP, undefined, tradeTs)).toStrictEqual({
        price: 0.5,
        priceUsd: null,
        amountNative: 0.5,
        amountUsd: null,
        rateDeferred: { kind: "native", priceUsd: true },
      });
      expect(await s.valueSwap(xUsdg(), ...BUY_X, undefined, tradeTs)).toMatchObject({
        amountNative: null,
        amountUsd: 250,
        rateDeferred: { kind: "stable" },
      });
    }
  });

  it("keeps the deepest pool's reading when it is fresh at the trade's time: the live tail, a catch-up, and a replay it traded in", async () => {
    // The live tail, the thin pool quiet for an hour: the reference's own rate.
    const live = servicePools([refPool({ lastTs: NOW - 60, reserve0: ODD_USDG.toString() }), thinPool(NOW - 3_600)]);
    expect(await live.getNativeUsd(NOW - 30)).toBeCloseTo(2_512.3456789, 9);
    expect(await live.getNativeUsd()).toBeCloseTo(2_512.3456789, 9);
    // A catch-up three days behind, at the state its own flushes keep current.
    const t = NOW - 3 * DAY;
    const catchUp = servicePools([refPool({ lastTs: t - 10, reserve0: ODD_USDG.toString() }), thinPool(t - 3_600)]);
    expect((await catchUp.valueSwap(wethPair(), ...WETH_SWAP, undefined, t)).amountUsd).toBeCloseTo(1_256.17283945, 6);
    // A replay whose deepest candidate is fresh at its time keeps that pool's
    // state, as the live path then would have: only a deeper pool lying ahead
    // makes the trade wait.
    const deep = poolOf("0xpdeep".padEnd(42, "0"), KNOWN_USDG, WETH, 240_000n * E6, 100n * E18, { lastTs: REPLAYED - 3_600 });
    expect(await servicePools([deep, refPool({ lastTs: NOW - 60 })]).valueSwap(wethPair(), ...WETH_SWAP, undefined, REPLAYED)).toStrictEqual({
      price: 0.5,
      priceUsd: 1_200,
      amountNative: 0.5,
      amountUsd: 1_200,
    });
    // A pool lying ahead counts only when the wall clock could elect it: one
    // outside the band, however deep, leaves the fresh pool's reading.
    const offBand = poolOf("0xpband".padEnd(42, "0"), KNOWN_USDG, WETH, 10n * E6, 1_000n * E18, { lastTs: NOW - 60 });
    expect(await servicePools([offBand, thinPool(REPLAYED - 3_600)]).getNativeUsd(REPLAYED)).toBe(3_000);
  });

  it("names the deepest pool, not a shallower one fresh at the trade's time, while the whole store is more than a day behind the wall clock", async () => {
    // The node froze two days back. A replay a day before its head finds the
    // thin pool fresh at its time and the reference at the head, more than
    // 900 s ahead of it.
    const head = NOW - 2 * DAY;
    const s = servicePools([refPool({ lastTs: head }), thinPool(head - DAY - 600)]);
    expect(await s.nativeUsdReferencePool()).toBeNull();
    expect(await s.nativeUsdReferencePool(head - DAY)).toBe("0xref0000000000000000000000000000000000000");
    expect((await s.valueSwap(wethPair(), ...WETH_SWAP, undefined, head - DAY)).rateDeferred).toEqual({
      kind: "native",
      priceUsd: true,
    });
  });

  it("lets a replayed price carry USD only when it was checked against the pool as the trade met it", async () => {
    const s = service();
    const deferredPriceUsd = async (pair: Pair, tradeState?: Pair) => {
      const v = await s.valueSwap(pair, ...WETH_SWAP, undefined, REPLAYED, tradeState);
      expect(v.rateDeferred?.kind).toBe("native");
      return v.rateDeferred?.kind === "native" ? v.rateDeferred.priceUsd : undefined;
    };
    // A v2 row from no more than 900 s after the trade, or from before it.
    expect(await deferredPriceUsd({ ...wethPair(), lastTs: REPLAYED + 900 })).toBe(true);
    expect(await deferredPriceUsd({ ...wethPair(), lastTs: REPLAYED - DAY })).toBe(true);
    // Today's row is not the pool the trade met.
    expect(await deferredPriceUsd({ ...wethPair(), lastTs: REPLAYED + 901 })).toBe(false);
    // A v4 swap's own post-swap state carries its time; a v4 row from today does not.
    expect(await deferredPriceUsd({ ...wethPair(), version: "v4", lastTs: REPLAYED })).toBe(true);
    expect(await deferredPriceUsd({ ...wethPair(), version: "v4", lastTs: NOW - 60 })).toBe(false);
    // A v3 row's reserves are balances read at the chain head, whatever its last_ts says...
    const v3Row: Pair = { ...wethPair(), version: "v3", lastTs: REPLAYED };
    expect(await deferredPriceUsd(v3Row)).toBe(false);
    // ...so a replayed v3 swap is priced only against the state it reports.
    expect(await deferredPriceUsd(v3Row, { ...v3Row, lastBlock: 2, lastTs: REPLAYED })).toBe(true);
    // A price the check dropped carries nothing.
    const drained = { ...wethPair(), reserve1: (2_000_000n * 10n ** 6n).toString(), lastTs: REPLAYED };
    const v = await s.valueSwap(drained, ...WETH_SWAP, undefined, REPLAYED);
    expect(v.price).toBeNull();
    expect(v.rateDeferred).toEqual({ kind: "native", priceUsd: false });
  });

  it("checks a replayed v3 swap's price against the state it reports, and a live one's against the row as before", async () => {
    const s = service();
    // The row holds today's balances: 1 WETH against 200 TOK, 100x below the
    // trade's 0.5 WETH per TOK. The swap left the pool at 1 WETH : 2 TOK.
    const row: Pair = { ...wethPair(), version: "v3", reserve1: (200n * 10n ** 6n).toString() };
    const own: Pair = { ...wethPair(), version: "v3", lastBlock: 2, lastTs: REPLAYED };
    expect(await s.valueSwap(row, ...WETH_SWAP, undefined, REPLAYED, own)).toMatchObject({
      price: 0.5,
      rateDeferred: { kind: "native", priceUsd: true },
    });
    // Reporting no active liquidity, it has no state of its own: the row's check, and no USD price.
    expect(await s.valueSwap(row, ...WETH_SWAP, undefined, REPLAYED)).toMatchObject({
      price: null,
      rateDeferred: { kind: "native", priceUsd: false },
    });
    // A dust print near the row's ratio but 100x off the state the swap reports is dropped.
    const dustOwn: Pair = { ...own, reserve1: (200n * 10n ** 6n).toString() };
    expect((await s.valueSwap(wethPair(), ...WETH_SWAP, undefined, REPLAYED, dustOwn)).price).toBeNull();
    // The live tail keeps the row's check, with or without the state.
    expect((await s.valueSwap(row, ...WETH_SWAP, undefined, NOW - 30, own)).price).toBeNull();
    expect((await s.valueSwap(wethPair(), ...WETH_SWAP, undefined, NOW - 30, dustOwn)).price).toBe(0.5);
  });

  it("leaves a replayed stable-quoted swap's native amount to the trade's own rate, and its USD as it was", async () => {
    const s = service();
    const replayed = await s.valueSwap(xUsdg(), ...BUY_X, undefined, REPLAYED);
    expect(replayed).toStrictEqual({
      price: 2.5,
      priceUsd: null,
      amountNative: null,
      amountUsd: 250,
      rateDeferred: { kind: "stable" },
    });
    const rate = await s.getNativeUsd(NOW - 30);
    const live = await s.valueSwap(xUsdg(), ...BUY_X, undefined, NOW - 30);
    const completed = valuationAtRate(replayed, rate);
    expect(completed.amountNative).toBe(live.amountNative);
    expect(completed).toStrictEqual({ price: 2.5, priceUsd: null, amountNative: 250 / rate!, amountUsd: 250 });
    // An unindexed stable has no leg to divide.
    const unindexed = poolOf("0xpxs0000000000000000000000000000000000000", XTOK, S18, 10_000n * E18, 25_000n * E18);
    const ref = refPool({ lastTs: NOW - 60 });
    const configured = new PriceService(
      {
        listStableCounterparties: async () => [ref],
        getMany: async () => new Map([[ref.address, ref] as const]),
        listByToken: async () => [],
      } as never,
      { get: async (address: string) => (address === S18 ? undefined : suiteToken(address)) } as never,
      { wrappedNative: WETH, stablecoins: [S18], trustedFactories: [FACTORY], minLiquidityNative: 0 } as never,
    );
    const v = await configured.valueSwap(unindexed, ...BUY_X, undefined, REPLAYED);
    expect(v).toMatchObject({ priceUsd: null, amountNative: null, amountUsd: null });
    expect("rateDeferred" in v).toBe(false);
  });

  it("defers nothing on a pool with neither WETH nor a stable, whose figures would need today's route walk", async () => {
    const xy = poolOf("0xpxy0000000000000000000000000000000000000", XTOK, YTOK, 1_000n * E18, 1_000n * E18);
    const v = await service().valueSwap(xy, "0", (10n * E18).toString(), (10n * E18).toString(), "0", undefined, REPLAYED);
    expect(v).toStrictEqual({ price: 1, priceUsd: null, amountNative: null, amountUsd: null });
  });

  it("completes nothing without a rate, and leaves a valuation that deferred nothing as it was", async () => {
    const deferred = await service().valueSwap(wethPair(), ...WETH_SWAP, undefined, REPLAYED);
    expect(valuationAtRate(deferred, null)).toStrictEqual({ price: 0.5, priceUsd: null, amountNative: 0.5, amountUsd: null });
    const live = { price: 0.5, priceUsd: 1_250, amountNative: 0.5, amountUsd: 1_250 };
    expect(valuationAtRate(live, 9_999)).toStrictEqual(live);
    // A price the check could not vouch for gets no USD price, but its USD.
    expect(
      valuationAtRate({ ...deferred, rateDeferred: { kind: "native", priceUsd: false } }, 2_000),
    ).toStrictEqual({ price: 0.5, priceUsd: null, amountNative: 0.5, amountUsd: 1_000 });
    // A stable leg's native amount is the leg over the rate.
    expect(
      valuationAtRate({ price: 2.5, priceUsd: 2.5, amountNative: null, amountUsd: 250, rateDeferred: { kind: "stable" } }, 2_000),
    ).toStrictEqual({ price: 2.5, priceUsd: 2.5, amountNative: 0.125, amountUsd: 250 });
  });
});

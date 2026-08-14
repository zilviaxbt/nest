import { describe, expect, it } from "vitest";

import type { Pair, Token } from "../types";
import { PriceService } from "./PriceService";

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
    { listByToken: async () => [] } as never,
    {
      get: async (address: string) => {
        counts.set(address, (counts.get(address) ?? 0) + 1);
        return store.get(address);
      },
    } as never,
    { wrappedNative: WETH, stablecoins: [], minLiquidityNative: 0 } as never,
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
        listByToken: async (addr: string) =>
          pairs.filter((p) => p.token0 === addr || p.token1 === addr),
      } as never,
      { get: async (address: string) => store.get(address) } as never,
      { wrappedNative: WETH, stablecoins: [], minLiquidityNative: 0.001 } as never,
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

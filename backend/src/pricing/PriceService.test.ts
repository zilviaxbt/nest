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

import { describe, expect, it } from "vitest";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import { poolForPosition } from "./lp-shared";

const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const USDC = "0x00000000000000000000000000000000000000c0";
const OTHER = "0x00000000000000000000000000000000000000d0";

function pool(over: Partial<DefiPoolDto>): DefiPoolDto {
  return {
    poolName: "WETH/USDC",
    poolHash: "0x0000000000000000000000000000000000000001",
    token0: "WETH",
    token1: "USDC",
    token0Address: WETH,
    token1Address: USDC,
    token0Decimals: 18,
    token1Decimals: 6,
    token0Image: null,
    token1Image: null,
    fee: 3000,
    version: "v3",
    factory: "",
    tvl: 0,
    volume24h: 0,
    volume30d: 0,
    apr: 0,
    reserve0: 0,
    reserve1: 0,
    ...over,
  };
}

// A pair that trades in v2 and in two v3 tiers; the deepest pool is the v2 one,
// and the 0.30% tier is deeper than the 0.05% tier.
const v2 = pool({ poolHash: "0x00000000000000000000000000000000000000a2", version: "v2", fee: 3000, tvl: 9_000 });
const tier30 = pool({ poolHash: "0x00000000000000000000000000000000000000b3", fee: 3000, tvl: 5_000 });
const tier05 = pool({ poolHash: "0x00000000000000000000000000000000000000b0", fee: 500, tvl: 1_000 });
const unrelated = pool({ poolHash: "0x00000000000000000000000000000000000000e1", token1Address: OTHER, fee: 500, tvl: 99_000 });
const pools = [unrelated, v2, tier30, tier05];

/** NFPM orders a position's tokens by address, whatever order the pool DTO uses. */
const position = (fee: number) => ({ token0: USDC, token1: WETH, fee });

describe("poolForPosition", () => {
  it("opens the v3 pool at the position's own fee tier", () => {
    // The pair-only match opened the first pool listed for the pair, the v2 one
    // here, where the 0.05% position the user clicked is not listed at all.
    expect(poolForPosition(pools, position(500))?.poolHash).toBe(tier05.poolHash);
    expect(poolForPosition(pools, position(3000))?.poolHash).toBe(tier30.poolHash);
  });

  it("falls back to the deepest v3 pool for the pair when its tier is not indexed", () => {
    expect(poolForPosition(pools, position(10_000))?.poolHash).toBe(tier30.poolHash);
  });

  it("falls back to any pool for the pair when the pair has no v3 pool indexed", () => {
    expect(poolForPosition([unrelated, v2], position(500))?.poolHash).toBe(v2.poolHash);
  });

  it("does not take a v2 pool's fee for a v3 tier match", () => {
    // v2 pools report 3000 too; only a v3 pool can hold a v3 position.
    expect(poolForPosition([v2, tier05], position(3000))?.poolHash).toBe(tier05.poolHash);
  });

  it("matches addresses case-insensitively and returns nothing for an unindexed pair", () => {
    expect(poolForPosition(pools, { token0: USDC.toUpperCase().replace("0X", "0x"), token1: WETH, fee: 500 })?.poolHash)
      .toBe(tier05.poolHash);
    expect(poolForPosition(pools, { token0: OTHER, token1: USDC, fee: 500 })).toBeUndefined();
  });
});

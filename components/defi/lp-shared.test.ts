import { describe, expect, it } from "vitest";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import { positionsForPool, type V3Position } from "@/lib/liquidity/actions";
import { V3_FACTORY, v3PoolAddress } from "@/lib/liquidity/constants";
import {
  nextSelectedPool,
  nextSelectedPosition,
  poolForPosition,
  withPools,
} from "./lp-shared";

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

// A pair that trades in v2 and in two official v3 tiers; the deepest pool is the
// v2 one, and the 0.30% tier is deeper than the 0.05% tier. The v3 pools sit at
// the addresses the official factory deploys them to.
const v2 = pool({ poolHash: "0x00000000000000000000000000000000000000a2", version: "v2", fee: 3000, tvl: 9_000 });
const tier30 = pool({ poolHash: v3PoolAddress(USDC, WETH, 3000), fee: 3000, tvl: 5_000, factory: V3_FACTORY });
const tier05 = pool({ poolHash: v3PoolAddress(USDC, WETH, 500), fee: 500, tvl: 1_000, factory: V3_FACTORY });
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

  it("never opens another DEX's v3 pool at the same tier, however deep", () => {
    // It would open as "Unsupported DEX", and a removal is refused for it.
    const fork = pool({ poolHash: "0x00000000000000000000000000000000000000f5", fee: 500, tvl: 50_000, factory: OTHER });
    expect(poolForPosition([fork, tier05], position(500))?.poolHash).toBe(tier05.poolHash);
  });

  it("opens the NFT's own pool when the list leaves its tier out, so the Remove tab lists it", () => {
    // Production's shape: CASHCAT/WETH's official 1% pool is in the top-50 list,
    // its 0.30% pool is not. Falling back to the 1% pool hid the 0.30% NFT from
    // the Remove tab, so it could not be withdrawn through Nest at all.
    const CASHCAT = "0x020bfc650a365f8bb26819deaabf3e21291018b4";
    const listed1pct = pool({
      poolName: "CASHCAT/ETH", token0: "CASHCAT", token1: "WETH", token0Address: CASHCAT, token1Address: WETH,
      token0Decimals: 18, token1Decimals: 18, token0Image: "cashcat.png", fee: 10_000, factory: V3_FACTORY,
      poolHash: "0xa70fc67c9f69da90b63a0e4c05d229954574e313", tvl: 2_000_000, reserve0: 5, reserve1: 7,
    });
    const nft: V3Position = {
      tokenId: 4242n, token0: CASHCAT, token1: WETH, fee: 3000, tickLower: -887220, tickUpper: 887220,
      liquidity: 10n ** 18n, tokensOwed0: 0n, tokensOwed1: 0n,
    };
    const opened = poolForPosition([listed1pct], nft)!;
    // The 0.30% pool's real address on production.
    expect(opened.poolHash.toLowerCase()).toBe("0xd42a491087a15e5afd51feb3606066cc152d2b09");
    expect(opened).toMatchObject({
      version: "v3", fee: 3000, factory: V3_FACTORY, poolName: "CASHCAT/ETH", token0: "CASHCAT",
      token0Address: CASHCAT, token1Address: WETH, token0Image: "cashcat.png",
      // Another pool's reserves would quote at another pool's price.
      reserve0: 0, reserve1: 0, tvl: 0,
    });
    // The modal reads the fee off that pool (3000) and lists the NFT.
    expect(positionsForPool([nft], opened.token0Address, opened.token1Address, 3000).map((p) => p.tokenId))
      .toEqual([4242n]);
  });

  it("opens the NFT's own v3 pool even when the pair is listed only in v2", () => {
    const opened = poolForPosition([unrelated, v2], position(500));
    expect(opened).toMatchObject({ poolHash: tier05.poolHash, version: "v3", fee: 500 });
  });

  it("does not take a v2 pool's fee for a v3 tier match", () => {
    // v2 pools report 3000 too; only a v3 pool can hold a v3 position.
    expect(poolForPosition([v2, tier05], position(3000))).toMatchObject({ poolHash: tier30.poolHash, version: "v3" });
  });

  it("matches addresses case-insensitively and returns nothing for an unindexed pair", () => {
    expect(poolForPosition(pools, { token0: USDC.toUpperCase().replace("0X", "0x"), token1: WETH, fee: 500 })?.poolHash)
      .toBe(tier05.poolHash);
    expect(poolForPosition(pools, { token0: OTHER, token1: USDC, fee: 500 })).toBeUndefined();
  });
});

describe("nextSelectedPool", () => {
  it("keeps the chosen pool while the pair is the same, even when a refresh drops it", () => {
    // My Nest's widget re-fetches the top pools every minute. Taking the deepest
    // remaining pool here put the typed amounts into a tier the user never chose.
    expect(nextSelectedPool(tier05, [unrelated, v2, tier30], USDC, WETH)).toBe(tier05);
    expect(nextSelectedPool(tier05, [], WETH, USDC)).toBe(tier05);
  });

  it("starts a new pair on its deepest listed pool, and has none for an unlisted pair", () => {
    expect(nextSelectedPool(tier05, pools, WETH, OTHER)).toBe(unrelated);
    expect(nextSelectedPool(null, pools, USDC, WETH)).toBe(v2);
    expect(nextSelectedPool(tier05, pools, OTHER, USDC)).toBeNull();
  });
});

describe("withPools", () => {
  it("adds the pools the list leaves out, by address, and keeps the list when none are", () => {
    expect(withPools([v2], tier05, null, undefined)).toEqual([v2, tier05]);
    const list = [v2, tier05];
    expect(withPools(list, { ...tier05, poolHash: tier05.poolHash.toUpperCase().replace("0X", "0x") })).toBe(list);
  });
});

describe("nextSelectedPosition", () => {
  const listed = [{ tokenId: 10n }, { tokenId: 11n }];

  it("selects the NFT \"Manage\" was clicked on, not the first one in its tier", () => {
    // Every deposit mints a new NFT, so a pool often holds several of the user's;
    // the first one was selected and "Remove 100%" exited it instead.
    expect(nextSelectedPosition(null, listed, 11n)).toBe(11n);
  });

  it("keeps the user's own choice while it is listed", () => {
    expect(nextSelectedPosition(10n, listed, 11n)).toBe(10n);
  });

  it("falls back to the first NFT listed, and to none while none is", () => {
    expect(nextSelectedPosition(null, [{ tokenId: 10n }], 11n)).toBe(10n);
    expect(nextSelectedPosition(12n, listed, null)).toBe(10n);
    expect(nextSelectedPosition(11n, [], 11n)).toBeNull();
  });
});

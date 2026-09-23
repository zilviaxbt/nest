import { describe, expect, it } from "vitest";

import type { IRepositories } from "../interfaces";
import type { PriceService } from "../pricing";
import type { DexConfig, Pair, Token } from "../types";
import { makeEnv } from "../test/kit";
import { nextRefreshDelayMs, TokenListingService } from "./TokenListingService";

/**
 * The degraded-pricing wipe guards (2026-09-20): with the node frozen five
 * days, every ETH/USD reference pool read as stale, getNativeUsd() went null,
 * every pair's WETH liquidity computed as 0, the floor filtered ALL of them,
 * and refresh() wrote an EMPTY set — replaceAll([])'s empty-input path
 * deleted the entire screener, every 30 seconds, for days. A rebuild that
 * cannot price the market must keep the last-good listing, never wipe it.
 */

const WETH = "0x000000000000000000000000000000000000beef";
const TKA = "0x00000000000000000000000000000000000000aa";
const POOL = "0x0000000000000000000000000000000000000a0a";

function token(address: string, symbol: string): Token {
  return { address, symbol, name: symbol, decimals: 18, totalSupply: "0", firstSeenBlock: 1, logoUrl: null };
}

function pair(): Pair {
  return {
    address: POOL,
    token0: TKA,
    token1: WETH,
    factory: "0xfac",
    createdBlock: 1,
    // 1 WETH each side — real liquidity once a rate exists.
    reserve0: "1000000000000000000",
    reserve1: "1000000000000000000",
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 1,
    lastTs: 1_700_000_000,
  };
}

function dex(): DexConfig {
  return {
    factories: [], v3Factories: [], v3RefreshIntervalMs: 0, v3RefreshMaxPools: 0,
    v4PoolManagers: [], v4Disabled: false, wrappedNative: WETH, stablecoins: [],
    minLiquidityNative: 0, minMarketCapLiquidityUsd: 0, maxMarketCapUsd: 1e15,
    listedQuotes: [], excludeStableBases: false, minListingLiquidityUsd: 100,
  };
}

async function seed(repos: IRepositories): Promise<void> {
  await repos.tokens.upsert(token(WETH, "WETH"));
  await repos.tokens.upsert(token(TKA, "TKA"));
  await repos.pairs.upsert(pair());
  // A last-good listing that MUST survive a degraded refresh.
  await repos.tokenListings.replaceAll([{
    address: TKA, primaryPool: POOL, volume24hUsd: 5, volume24hNative: 1, txns24h: 2,
    priceChange24h: null, liquidityUsd: 4_000, pairCount: 1, lastTs: 10, updatedAt: 10,
  }]);
}

describe("refresh cadence invariant", () => {
  it("never schedules the next refresh sooner than the last one took", () => {
    // 2026-09-23: against ~1M pairs a refresh runs minutes; a 30s interval
    // meant back-to-back grinds that starved the live poller and kept the
    // gap-replay gate shut. The interval is a floor, not a metronome.
    expect(nextRefreshDelayMs(30_000, 240_000)).toBe(240_000);
    expect(nextRefreshDelayMs(300_000, 240_000)).toBe(300_000);
    expect(nextRefreshDelayMs(30_000, 500)).toBe(30_000);
  });
});

describe("TokenListingService degraded-pricing guards", () => {
  it("keeps the last-good listing when the ETH/USD reference is unavailable", async () => {
    const { repos } = makeEnv();
    await seed(repos);
    const price = {
      getNativeUsd: async () => null, // every reference pool stale
      primeTokens: () => {},
      isStablecoin: async () => false,
    } as unknown as PriceService;

    const svc = new TokenListingService(repos, price, dex());
    expect(await svc.refresh()).toBe(-1); // skipped, not an empty rebuild

    const kept = await repos.tokenListings.getMany([TKA]);
    expect(kept.get(TKA)?.liquidityUsd).toBe(4_000); // untouched
  });

  it("refuses to write zero rows out of a nonempty market", async () => {
    const { repos } = makeEnv();
    await seed(repos);
    const price = {
      // A rate exists, but the floor filters every pair (reserves too thin
      // for the $100 minimum at this rate) — same wipe shape, different path.
      getNativeUsd: async () => 0.000001,
      primeTokens: () => {},
      isStablecoin: async () => false,
    } as unknown as PriceService;

    const svc = new TokenListingService(repos, price, dex());
    expect(await svc.refresh()).toBe(-1);
    expect((await repos.tokenListings.getMany([TKA])).size).toBe(1);
  });

  it("still rebuilds normally when pricing works", async () => {
    const { repos } = makeEnv();
    await seed(repos);
    const price = {
      getNativeUsd: async () => 2_000, // 2 WETH ≈ $4k liquidity — over the floor
      primeTokens: () => {},
      isStablecoin: async () => false,
    } as unknown as PriceService;

    const svc = new TokenListingService(repos, price, dex());
    expect(await svc.refresh()).toBe(1);
    const row = (await repos.tokenListings.getMany([TKA])).get(TKA);
    expect(row?.primaryPool).toBe(POOL);
    expect(row?.liquidityUsd).toBeCloseTo(4_000, 5);
  });
});

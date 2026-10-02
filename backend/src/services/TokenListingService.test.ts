import { describe, expect, it } from "vitest";

import {
  lengthPrefilterDigits,
  sanitizeWethDecimals,
} from "../database/repositories/listingRebuildSql";
import type { IRepositories } from "../interfaces";
import type { PriceService } from "../pricing";
import type { DexConfig, Pair, Token } from "../types";
import { makeEnv } from "../test/kit";
import { rawToNumber } from "../utils";
import { nextRefreshDelayMs, TokenListingService } from "./TokenListingService";

/**
 * The degraded-pricing wipe guards (2026-09-20): with the node frozen five
 * days, every ETH/USD reference pool read as stale, getNativeUsd() went null,
 * every pair's WETH liquidity computed as 0, the floor filtered ALL of them,
 * and refresh() wrote an EMPTY set — replaceAll([])'s empty-input path
 * deleted the entire screener, every 30 seconds, for days. A rebuild that
 * cannot price the market must keep the last-good listing, never wipe it.
 *
 * Since 2026-09-30 the fold runs in SQL by default with the JS loop kept as
 * the rollback path; every guard must hold on BOTH (describe.each below).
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
    v4PoolManagers: [], v4Disabled: false, v4InitPrepassEnabled: false, wrappedNative: WETH, stablecoins: [],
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

describe.each(["sql", "in-process"] as const)("TokenListingService degraded-pricing guards [%s]", (mode) => {
  it("keeps the last-good listing when the ETH/USD reference is unavailable", async () => {
    const { repos } = makeEnv();
    await seed(repos);
    const price = {
      getNativeUsd: async () => null, // every reference pool stale
      primeTokens: () => {},
      isStablecoin: async () => false,
    } as unknown as PriceService;

    const svc = new TokenListingService(repos, price, dex(), mode);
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
      // On the SQL path the 19-digit reserve never even converts: the length
      // pre-filter sits at 24 digits for floor 100 / rate 1e-6, so liquidity
      // reads 0, while the candidates probe says the market is nonempty.
      getNativeUsd: async () => 0.000001,
      primeTokens: () => {},
      isStablecoin: async () => false,
    } as unknown as PriceService;

    const svc = new TokenListingService(repos, price, dex(), mode);
    expect(await svc.refresh()).toBe(-1);
    const kept = await repos.tokenListings.getMany([TKA]);
    expect(kept.size).toBe(1);
    expect(kept.get(TKA)?.liquidityUsd).toBe(4_000);
  });

  it("still rebuilds normally when pricing works", async () => {
    const { repos } = makeEnv();
    await seed(repos);
    const price = {
      getNativeUsd: async () => 2_000, // 2 WETH ≈ $4k liquidity — over the floor
      primeTokens: () => {},
      isStablecoin: async () => false,
    } as unknown as PriceService;

    const svc = new TokenListingService(repos, price, dex(), mode);
    expect(await svc.refresh()).toBe(1);
    const row = (await repos.tokenListings.getMany([TKA])).get(TKA);
    expect(row?.primaryPool).toBe(POOL);
    expect(row?.liquidityUsd).toBeCloseTo(4_000, 5);
    // No pair_hourly rows ⇒ no window stats: volumes 0, txns 0, change NULL.
    expect(row?.volume24hUsd).toBe(0);
    expect(row?.volume24hNative).toBe(0);
    expect(row?.txns24h).toBe(0);
    expect(row?.priceChange24h).toBeNull();
    expect(row?.pairCount).toBe(1);
    expect(row?.lastTs).toBe(1_700_000_000);
  });
});

describe("listing rebuild parameter helpers", () => {
  it("lengthPrefilterDigits stays strictly conservative and disables itself when it cannot help", () => {
    expect(lengthPrefilterDigits(50, 2695.4579585963747, 18)).toBe(14);
    expect(lengthPrefilterDigits(50, 3000, 18)).toBe(14);
    expect(lengthPrefilterDigits(0, 3000, 18)).toBe(0); // floor 0 keeps zero-liquidity pairs
    expect(lengthPrefilterDigits(50, null, 18)).toBe(0); // no rate → every liquidity is 0 anyway
    expect(lengthPrefilterDigits(50, 1e-6, 18)).toBe(24);
    expect(lengthPrefilterDigits(50, 3000, null)).toBe(0); // unusable decimals → liquidity 0
  });

  it("never skips a reserve that could have cleared the floor (seeded property)", () => {
    // mulberry32 — fixed seed, no Date.now.
    let s = 0x9e3779b9;
    const rand = () => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const cases: Array<[number, number]> = [
      [50, 2695.4579585963747],
      [100, 1e-6],
      [64, 2048],
      [1, 50_000],
    ];
    for (const [minLiq, ethUsd] of cases) {
      const digits = lengthPrefilterDigits(minLiq, ethUsd, 18);
      for (let i = 0; i < 2_000; i++) {
        const len = 1 + Math.floor(rand() * 40);
        let raw = String(1 + Math.floor(rand() * 9));
        while (raw.length < len) raw += String(Math.floor(rand() * 10));
        if (raw.length < digits) {
          expect(rawToNumber(raw, 18) * 2 * ethUsd).toBeLessThan(minLiq);
        }
      }
    }
  });

  it("sanitizeWethDecimals mirrors rawToNumber's throw→0 domain", () => {
    expect(sanitizeWethDecimals(18)).toBe(18);
    expect(sanitizeWethDecimals(0)).toBe(0);
    expect(sanitizeWethDecimals(18.5)).toBeNull();
    expect(sanitizeWethDecimals(81)).toBeNull();
    expect(sanitizeWethDecimals(-1)).toBeNull();
  });
});

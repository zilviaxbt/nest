import { describe, expect, it, vi } from "vitest";

import type { IRepositories, TokenListingRow } from "../interfaces";
import { makeEnv } from "../test/kit";
import type { DexConfig, LaunchConfig, Pair, Token } from "../types";
import type { PriceService } from "../pricing";
import { AnalyticsService } from "./AnalyticsService";

/**
 * Read-path behavior over the real SQLite adapter:
 *
 *  - /tokens and /search are served from the token_listings rollup — the old
 *    paths awaited buildTokenStats serially per token (pairs.listByToken +
 *    pairLiquidity per pair), thousands of sequential queries per request;
 *  - tokenCandleCloses keeps the NEWEST candle buckets, fixing the sparkline
 *    that froze once a pair outgrew 500 buckets.
 *
 * The PriceService stub implements ONLY the batched paths' calls, so any
 * regression into the legacy per-token walk throws instead of passing silently.
 */

const WETH = "0x000000000000000000000000000000000000beef";
const TKA = "0x00000000000000000000000000000000000000aa";
const TKB = "0x00000000000000000000000000000000000000bb";
const POOL_A = "0x0000000000000000000000000000000000000a0a";
const POOL_B = "0x0000000000000000000000000000000000000b0b";

function token(address: string, symbol: string, totalSupply = "0"): Token {
  return { address, symbol, name: symbol, decimals: 18, totalSupply, firstSeenBlock: 1, logoUrl: null };
}

function pair(address: string, base: string): Pair {
  return {
    address,
    token0: base,
    token1: WETH,
    factory: "0xfac",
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

function listing(
  address: string,
  primaryPool: string,
  over: Partial<TokenListingRow> = {},
): TokenListingRow {
  return {
    address,
    primaryPool,
    volume24hUsd: 0,
    volume24hNative: 0,
    txns24h: 0,
    priceChange24h: null,
    liquidityUsd: 0,
    liquidityNative: null,
    pairCount: 1,
    lastTs: 0,
    updatedAt: 0,
    ...over,
  };
}

function makeService(repos: IRepositories, dexOver: Partial<DexConfig> = {}): AnalyticsService {
  const price = {
    getNativeUsd: async () => 2_000,
    spotPriceNativeFromPair: async () => 0.001,
  } as unknown as PriceService;
  const dex: DexConfig = {
    factories: [],
    v3Factories: [],
    trustedFactories: [],
    poolProvenance: "observe",
    v3RefreshIntervalMs: 0,
    v3RefreshMaxPools: 0,
    v4PoolManagers: [],
    v4Disabled: false,
    v4InitPrepassEnabled: false,
    wrappedNative: WETH,
    stablecoins: [],
    minLiquidityNative: 0,
    minMarketCapLiquidityUsd: 0,
    maxMarketCapUsd: 1e15,
    listedQuotes: [],
    excludeStableBases: false,
    minListingLiquidityUsd: 0,
    ...dexOver,
  };
  const launch: LaunchConfig = {
    factories: [],
    launchpadUrl: "",
    graduationTargetNative: 0,
    lookbackBlocks: 0,
    synthDisabled: false,
  };
  return new AnalyticsService(repos, price, dex, launch);
}

async function seedListed(repos: IRepositories): Promise<void> {
  await repos.tokens.upsert(token(WETH, "WETH"));
  await repos.tokens.upsert(token(TKA, "TKA", (10n ** 21n).toString())); // supply 1000
  await repos.tokens.upsert(token(TKB, "TKB"));
  await repos.pairs.upsert(pair(POOL_A, TKA));
  await repos.pairs.upsert(pair(POOL_B, TKB));
  await repos.tokenListings.replaceAll([
    listing(TKA, POOL_A, {
      volume24hUsd: 100,
      volume24hNative: 10,
      txns24h: 7,
      priceChange24h: 0.25,
      liquidityUsd: 5_000,
      pairCount: 2,
    }),
    listing(TKB, POOL_B, { volume24hUsd: 400, volume24hNative: 40, liquidityUsd: 9_000 }),
  ]);
}

describe("AnalyticsService.tokens (rollup-backed)", () => {
  it("serves /tokens from token_listings with no per-token pair walk", async () => {
    const { repos } = makeEnv();
    await seedListed(repos);
    const listByToken = vi.spyOn(repos.pairs, "listByToken");
    const service = makeService(repos);

    const rows = await service.tokens(10);

    // Ranked by 24h native volume, stats straight from the rollup.
    expect(rows.map((r) => r.symbol)).toEqual(["TKB", "TKA"]);
    const tka = rows[1];
    expect(tka.volume24hUsd).toBe(100);
    expect(tka.volume24hNative).toBe(10);
    expect(tka.liquidityUsd).toBe(5_000);
    expect(tka.priceChange24h).toBe(0.25);
    expect(tka.pairs).toBe(2);
    // Spot resolved live from the primary pool: 0.001 WETH × $2000.
    expect(tka.priceUsd).toBeCloseTo(2);
    // FDV = price × total supply (1000).
    expect(tka.marketCapUsd).toBeCloseTo(2_000);
    // The whole point: no pairs.listByToken × pairLiquidity walk per token.
    expect(listByToken).not.toHaveBeenCalled();
  });

  /**
   * ETHZILLA (0x9e04…5a29b) declares `decimals() = 0` and `totalSupply() = 6.9e76`
   * — ~60% of max uint256 — against a genuinely funded pool, so the liquidity
   * floor lets it through. FDV lands at ~$1e77: arithmetically correct, and it
   * sorted above every real token on the screener's default market-cap ordering.
   */
  it("suppresses a market cap past the plausibility ceiling", async () => {
    const { repos } = makeEnv();
    // "69" followed by 75 zeros, at 0 decimals.
    await repos.tokens.upsert({ ...token(TKA, "ZILLA", "69".padEnd(77, "0")), decimals: 0 });
    await repos.pairs.upsert(pair(POOL_A, TKA));
    await repos.tokenListings.replaceAll([listing(TKA, POOL_A, { liquidityUsd: 6_800 })]);

    const [row] = await makeService(repos).tokens(10);

    expect(row.symbol).toBe("ZILLA");
    // The price is real and still reported — only the derived cap is withheld.
    expect(row.priceUsd).toBeCloseTo(2);
    expect(row.marketCapUsd).toBeNull();
  });

  it("reports the same cap when the ceiling is disabled", async () => {
    const { repos } = makeEnv();
    await repos.tokens.upsert({ ...token(TKA, "ZILLA", "69".padEnd(77, "0")), decimals: 0 });
    await repos.pairs.upsert(pair(POOL_A, TKA));
    await repos.tokenListings.replaceAll([listing(TKA, POOL_A, { liquidityUsd: 6_800 })]);

    const [row] = await makeService(repos, { maxMarketCapUsd: 0 }).tokens(10);

    expect(row.marketCapUsd).toBeGreaterThan(1e70);
  });

  it("clips a poisoned 24h change instead of forwarding it", async () => {
    const { repos } = makeEnv();
    await repos.tokens.upsert(token(TKA, "TKA"));
    await repos.pairs.upsert(pair(POOL_A, TKA));
    // > 3,000% in 24h ⇒ a dust-poisoned open price, shown as "—" not a number.
    await repos.tokenListings.replaceAll([listing(TKA, POOL_A, { priceChange24h: 50 })]);

    const rows = await makeService(repos).tokens(10);
    expect(rows[0].priceChange24h).toBeNull();
  });

  it("falls back to bare metadata (not the serial walk) before the rollup seeds", async () => {
    const { repos } = makeEnv();
    await repos.tokens.upsert(token(TKA, "TKA"));
    const listByToken = vi.spyOn(repos.pairs, "listByToken");

    const rows = await makeService(repos).tokens(10);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      address: TKA,
      symbol: "TKA",
      priceUsd: null,
      volume24hUsd: 0,
      pairs: 0,
    });
    expect(listByToken).not.toHaveBeenCalled();
  });
});

describe("AnalyticsService.search (rollup-scored, cached)", () => {
  it("scores candidates from the rollup and skips the per-token walk", async () => {
    const { repos } = makeEnv();
    await seedListed(repos);
    const listByToken = vi.spyOn(repos.pairs, "listByToken");
    const service = makeService(repos);

    const result = await service.search("tk");

    // Market-cap ranking: TKA has supply (FDV $2000), TKB has none (null → 0).
    expect(result.tokens.map((t) => t.symbol)).toEqual(["TKA", "TKB"]);
    expect(result.tokens[0].liquidityUsd).toBe(5_000);
    expect(result.tokens[0].volume24hNative).toBe(10);
    expect(listByToken).not.toHaveBeenCalled();
  });

  it("keeps unlisted candidates as metadata-only rows instead of dropping them", async () => {
    const { repos } = makeEnv();
    await seedListed(repos);
    await repos.tokens.upsert(token("0x00000000000000000000000000000000000000cc", "TKC"));

    const result = await makeService(repos).search("tk");

    const tkc = result.tokens.find((t) => t.symbol === "TKC");
    expect(tkc).toMatchObject({ priceUsd: null, liquidityUsd: null, volume24hUsd: 0 });
  });

  it("serves repeats of a normalized query from the short cache", async () => {
    const { repos } = makeEnv();
    await seedListed(repos);
    const searchSpy = vi.spyOn(repos.tokens, "search");
    const service = makeService(repos);

    const first = await service.search("tka");
    const second = await service.search("  TKA  "); // normalizes to the same key

    expect(second).toBe(first);
    expect(searchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("AnalyticsService.tokenCandleCloses (sparkline advance fix)", () => {
  it("keeps the NEWEST 500 buckets so a series keeps advancing past 500", async () => {
    const { repos } = makeEnv();
    await repos.tokens.upsert(token(WETH, "WETH"));
    await repos.tokens.upsert(token(TKA, "TKA"));
    await repos.pairs.upsert(pair(POOL_A, TKA));

    const HOUR = 3_600;
    const base = 1_700_000_000;
    await repos.candles.upsertMany(
      Array.from({ length: 600 }, (_, i) => ({
        pair: POOL_A,
        intervalSec: HOUR,
        time: base + i * HOUR,
        open: 1,
        high: 1,
        low: 1,
        close: 1 + i / 1_000,
        volume: 1,
      })),
    );

    const out = await makeService(repos).tokenCandleCloses([{ address: TKA, spotUsd: null }]);
    const series = out[TKA];

    // Regression guard for a user-visible correctness bug: the old read was
    // candles.list(pair, interval, 0, now) then slice(0, 500) — which keeps the
    // OLDEST buckets, so once a pair outgrew 500 buckets its sparkline stopped
    // advancing forever (it would end here at bucket #499). The fix reads
    // ORDER BY time DESC LIMIT 500 and reverses back to ascending.
    expect(series).toHaveLength(500);
    expect(series[0].t).toBe(base + 100 * HOUR);
    expect(series[series.length - 1].t).toBe(base + 599 * HOUR); // newest bucket present
    // Still ascending for chart consumers.
    expect(series[1].t - series[0].t).toBe(HOUR);
  });
});

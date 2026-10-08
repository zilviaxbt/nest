import { describe, expect, it, vi } from "vitest";

import type { IRepositories, TokenListingRow } from "../interfaces";
import { makeEnv } from "../test/kit";
import type { DexConfig, LaunchConfig, Pair, PairVersion, Token } from "../types";
import type { PriceService } from "../pricing";
import { AnalyticsService, type PairDTO } from "./AnalyticsService";
import { ROUTINE_SKIP_MAX_AGE_SECONDS, ROUTINE_SKIP_MAX_BLOCKS } from "./pairReserveGate";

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

/** The rollup paths' price calls, and nothing else (see the file header). */
function rollupPrice(): PriceService {
  return {
    getNativeUsd: async () => 2_000,
    spotPriceNativeFromPair: async () => 0.001,
  } as unknown as PriceService;
}

function makeService(
  repos: IRepositories,
  dexOver: Partial<DexConfig> = {},
  price: PriceService = rollupPrice(),
): AnalyticsService {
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

describe("AnalyticsService.pairs version filter", () => {
  /** n as a 20-byte address, clear of the fixed addresses above. */
  const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
  const weth = (n: number) => (BigInt(n) * 10n ** 18n).toString();

  // More v4 pools than the 200-DTO slice computePairs builds for a small limit
  // (max(limit × 4, 200)), all deeper than any v2/v3 pool — production's shape
  // on 2026-10-07, where the 200 deepest pools were all v4. A filter applied
  // after that slice finds nothing here.
  const V4_POOLS = 210;
  const V2_DEEP = addr(0x9001);
  const V3_MID = addr(0x9002);
  const V2_SHALLOW = addr(0x9003);

  function versionedPair(address: string, base: string, version: PairVersion, wethReserve: string, createdBlock: number): Pair {
    return { ...pair(address, base), version, reserve1: wethReserve, createdBlock };
  }

  async function seedVersions(repos: IRepositories): Promise<void> {
    await repos.tokens.upsert(token(WETH, "WETH"));
    for (let i = 0; i < V4_POOLS; i++) {
      const base = addr(0x1000 + i);
      await repos.tokens.upsert(token(base, `V4T${i}`));
      await repos.pairs.upsert(versionedPair(addr(0x5000 + i), base, "v4", weth(1_000 + i), 10 + i));
    }
    const deep = [
      [V2_DEEP, "v2", 500],
      [V3_MID, "v3", 300],
      [V2_SHALLOW, "v2", 100],
    ] as const;
    for (const [i, [address, version, reserve]] of deep.entries()) {
      const base = addr(0x2000 + i);
      await repos.tokens.upsert(token(base, `${version.toUpperCase()}T${i}`));
      await repos.pairs.upsert(versionedPair(address, base, version, weth(reserve), 1_000 + i));
    }
  }

  /** The pairs path's price calls: liquidity is 2 × the WETH reserve (token1 here) at $2000. */
  function pairsPrice(): PriceService {
    return {
      ...rollupPrice(),
      pairLiquidity: async (p: Pair) => {
        const native = (Number(BigInt(p.reserve1) / 10n ** 15n) / 1_000) * 2;
        return { native, usd: native * 2_000 };
      },
    } as unknown as PriceService;
  }

  async function setup() {
    const { repos } = makeEnv();
    await seedVersions(repos);
    return { repos, service: makeService(repos, {}, pairsPrice()) };
  }

  const addresses = (rows: PairDTO[]) => rows.map((r) => r.address);

  it("applies the filter before the limit, so a v4-heavy top still yields v2/v3 rows", async () => {
    const { service } = await setup();

    const unfiltered = await service.pairs(2, "liquidity");
    expect(unfiltered.map((r) => r.version)).toEqual(["v4", "v4"]);

    const lp = await service.pairs(2, "liquidity", ["v2", "v3"]);
    expect(addresses(lp)).toEqual([V2_DEEP, V3_MID]);
    expect(lp.map((r) => r.version)).toEqual(["v2", "v3"]);
    expect(lp[0].liquidityUsd).toBe(2_000_000);

    expect(addresses(await service.pairs(5, "liquidity", ["v3"]))).toEqual([V3_MID]);
    expect((await service.pairs(3, "recent", ["v4"])).map((r) => r.version)).toEqual(["v4", "v4", "v4"]);
  });

  it("serves the unfiltered list when no versions, or all three, are named", async () => {
    const { service } = await setup();

    const plain = await service.pairs(3, "liquidity");
    expect(await service.pairs(3, "liquidity", undefined)).toBe(plain);
    expect(await service.pairs(3, "liquidity", [])).toBe(plain);
    expect(await service.pairs(3, "liquidity", ["v4", "v3", "v2"])).toBe(plain);
    expect(plain.every((r) => r.version === "v4")).toBe(true);
  });

  it("caches a filtered list under its own key, shared by equivalent filters", async () => {
    const { repos, service } = await setup();
    const reads = vi.spyOn(repos.pairs, "listByQuote");

    const lp = await service.pairs(3, "liquidity", ["v2", "v3"]);
    expect(await service.pairs(3, "liquidity", ["v3", "v2", "v3"])).toBe(lp);
    expect(reads).toHaveBeenCalledTimes(1);

    const plain = await service.pairs(3, "liquidity");
    expect(plain).not.toBe(lp);
    expect(addresses(plain)).not.toEqual(addresses(lp));
    expect(reads).toHaveBeenCalledTimes(2);

    expect(addresses(await service.pairs(3, "liquidity", ["v3"]))).toEqual([V3_MID]);
    expect(reads).toHaveBeenCalledTimes(3);
  });

  it("returns nothing, and reads nothing, for a filter naming no version it knows", async () => {
    const { repos, service } = await setup();
    const reads = vi.spyOn(repos.pairs, "listByQuote");

    expect(await service.pairs(3, "liquidity", ["v5" as PairVersion])).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });

  it("shares one listable read between builds that overlap it, and reads again after", async () => {
    const { repos, service } = await setup();
    // Each build's answer when it reads alone, from a service with nothing shared.
    const solo = makeService(repos, {}, pairsPrice());
    const expected = [
      await solo.pairs(3, "liquidity"),
      await solo.pairs(3, "liquidity", ["v2", "v3"]),
      await solo.pairs(3, "volume", ["v3"]),
      await solo.pairs(3, "recent"),
    ];

    const read = repos.pairs.listByQuote.bind(repos.pairs);
    const reads = vi.spyOn(repos.pairs, "listByQuote").mockImplementation(async (quote, limit) => {
      // Hold the read open so the other builds arrive while it is in flight.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return read(quote, limit);
    });

    const overlapping = await Promise.all([
      service.pairs(3, "liquidity"),
      service.pairs(3, "liquidity", ["v2", "v3"]),
      service.pairs(3, "volume", ["v3"]),
      service.pairs(3, "recent"),
    ]);
    expect(reads).toHaveBeenCalledTimes(1);
    // Every build sorted its own copy, so sharing changed no answer.
    expect(overlapping).toEqual(expected);

    // Nothing is kept once the read settles: a later build reads afresh.
    await service.pairs(4, "liquidity", ["v2", "v3"]);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("fails every build sharing a failed read, and the next build reads again", async () => {
    const { repos, service } = await setup();
    const read = repos.pairs.listByQuote.bind(repos.pairs);
    const reads = vi
      .spyOn(repos.pairs, "listByQuote")
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error("canceling statement due to statement timeout");
      })
      .mockImplementation(read);

    const results = await Promise.allSettled([
      service.pairs(2, "liquidity"),
      service.pairs(2, "liquidity", ["v2", "v3"]),
    ]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(reads).toHaveBeenCalledTimes(1);

    expect(addresses(await service.pairs(2, "liquidity", ["v2", "v3"]))).toEqual([V2_DEEP, V3_MID]);
    expect(reads).toHaveBeenCalledTimes(2);
  });
});

describe("AnalyticsService.pairs confirmed reserves", () => {
  /**
   * The DeFi LP list (`confirmed`) ranks only pools whose stored reserves the
   * DB can stand behind. On production (2026-10-07) 37 of the 50 rows it would
   * otherwise list held under 0.01 WETH: 27 official v2 pools stored at ~104
   * WETH from before a block range the indexer still owes, their liquidity
   * pulled inside it, and pools that named themselves as their own factory
   * and held no WETH at all.
   */
  const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
  const weth = (n: number) => (BigInt(n) * 10n ** 18n).toString();
  const FACTORY = addr(0xfac0);

  // Owed ranges: one pending, one parked. Parked blocks are owed too.
  const PENDING_GAP = { fromBlock: 150, toBlock: 200 };
  const PARKED_GAP = { fromBlock: 350, toBlock: 400 };

  const SELF_ANNOUNCED = addr(0x9101); // its own factory; reserves from its own Syncs
  const BEFORE_PENDING = addr(0x9102); // last seen before the pending gap
  const BEFORE_PARKED = addr(0x9103); // past the pending gap, before the parked one
  const AT_GAP_END = addr(0x9104); // last seen at the last owed block
  const LIVE_V2 = addr(0x9105);
  const LIVE_V3 = addr(0x9106);

  async function setup() {
    const { repos } = makeEnv();
    await repos.tokens.upsert(token(WETH, "WETH"));
    const pools = [
      [SELF_ANNOUNCED, "v2", 900, 500, SELF_ANNOUNCED],
      [BEFORE_PENDING, "v2", 800, 120, FACTORY],
      [BEFORE_PARKED, "v3", 700, 300, FACTORY],
      [AT_GAP_END, "v2", 600, PARKED_GAP.toBlock, FACTORY],
      [LIVE_V2, "v2", 50, 450, FACTORY],
      [LIVE_V3, "v3", 40, PARKED_GAP.toBlock + 1, FACTORY],
    ] as const;
    for (const [i, [address, version, reserve, lastBlock, factory]] of pools.entries()) {
      const base = addr(0x3000 + i);
      await repos.tokens.upsert(token(base, `C${i}`));
      await repos.pairs.upsert({ ...pair(address, base), version, factory, reserve1: weth(reserve), lastBlock });
    }
    await repos.ingestGaps.record({ ...PENDING_GAP, createdTs: 1 });
    await repos.ingestGaps.record({ ...PARKED_GAP, createdTs: 1 });
    await repos.ingestGaps.park(PARKED_GAP.fromBlock, PARKED_GAP.toBlock);
    const price = {
      ...rollupPrice(),
      pairLiquidity: async (p: Pair) => {
        const native = (Number(BigInt(p.reserve1) / 10n ** 15n) / 1_000) * 2;
        return { native, usd: native * 2_000 };
      },
    } as unknown as PriceService;
    return { repos, price, service: makeService(repos, {}, price) };
  }

  const addresses = (rows: PairDTO[]) => rows.map((r) => r.address);

  it("drops self-announced pools and pools last seen before an owed block range", async () => {
    const { service } = await setup();

    expect(addresses(await service.pairs(10, "liquidity", ["v2", "v3"], true))).toEqual([LIVE_V2, LIVE_V3]);
    // Without the gate every pool ranks by its stored reserve, as before.
    expect(addresses(await service.pairs(10, "liquidity", ["v2", "v3"]))).toEqual([
      SELF_ANNOUNCED,
      BEFORE_PENDING,
      BEFORE_PARKED,
      AT_GAP_END,
      LIVE_V2,
      LIVE_V3,
    ]);
    expect(addresses(await service.pairs(10, "liquidity", undefined, true))).toEqual([LIVE_V2, LIVE_V3]);
  });

  it("reads the owed ranges just before each pool read, and caches a confirmed list under its own key", async () => {
    const { repos, service } = await setup();
    const gapReads = vi.spyOn(repos.ingestGaps, "listAll");
    const reads = vi.spyOn(repos.pairs, "listByQuote");

    const plain = await service.pairs(10, "liquidity", ["v2", "v3"]);
    const confirmed = await service.pairs(10, "liquidity", ["v2", "v3"], true);
    expect(confirmed).not.toBe(plain);
    expect(await service.pairs(10, "liquidity", ["v3", "v2"], true)).toBe(confirmed);
    expect(await service.pairs(10, "liquidity", ["v2", "v3"])).toBe(plain);
    // Every pool read takes the ledger first, so a confirmed build can join any of them.
    expect(reads).toHaveBeenCalledTimes(2);
    expect(gapReads).toHaveBeenCalledTimes(2);
    expect(gapReads.mock.invocationCallOrder[0]).toBeLessThan(reads.mock.invocationCallOrder[0]);
    expect(reads.mock.invocationCallOrder[0]).toBeLessThan(gapReads.mock.invocationCallOrder[1]);
    expect(gapReads.mock.invocationCallOrder[1]).toBeLessThan(reads.mock.invocationCallOrder[1]);
  });

  /** GapReplayer finishing PENDING_GAP: the Sync that drained BEFORE_PENDING is flushed, then the row is deleted. */
  async function replayPendingGap(repos: IRepositories): Promise<void> {
    await repos.pairs.updateReserves(BEFORE_PENDING, "0", "0", 180, 1_700_000_100);
    await repos.ingestGaps.delete(PENDING_GAP.fromBlock, PENDING_GAP.toBlock);
  }

  it("keeps a pool out when its range is replayed during the pool read", async () => {
    // The gate read the ledger after the pools. A range finished between the
    // two reads was gone from the ledger while the pool read held its pools'
    // pre-replay reserves, so the confirmed list ranked a drained pool first at
    // WETH it no longer held, and the BFF cached that for a minute.
    const { repos, price } = await setup();
    await repos.ingestGaps.delete(PARKED_GAP.fromBlock, PARKED_GAP.toBlock);
    const read = repos.pairs.listByQuote.bind(repos.pairs);
    vi.spyOn(repos.pairs, "listByQuote").mockImplementationOnce(async (quote, limit) => {
      const snapshot = await read(quote, limit);
      await replayPendingGap(repos);
      return snapshot;
    });
    const lp = () => makeService(repos, {}, price).pairs(10, "liquidity", ["v2", "v3"], true);

    expect(addresses(await lp())).toEqual([BEFORE_PARKED, AT_GAP_END, LIVE_V2, LIVE_V3]);
    // The next build sees the replay and ranks the drained pool by what it holds.
    expect((await lp()).map((r) => [r.address, r.liquidityUsd])).toEqual([
      [BEFORE_PARKED, 2_800_000],
      [AT_GAP_END, 2_400_000],
      [LIVE_V2, 200_000],
      [LIVE_V3, 160_000],
      [BEFORE_PENDING, 0],
    ]);
  });

  it("keeps a pool out when a confirmed build joins a pool read taken before its range was replayed", async () => {
    // A build sharing a read already in flight has no ledger read of its own
    // from before that read began: reading the ledger first in the build
    // itself would see the range gone and confirm the pool from the older read.
    const { repos, price } = await setup();
    await repos.ingestGaps.delete(PARKED_GAP.fromBlock, PARKED_GAP.toBlock);
    const service = makeService(repos, {}, price);
    const read = repos.pairs.listByQuote.bind(repos.pairs);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads = vi.spyOn(repos.pairs, "listByQuote").mockImplementationOnce(async (quote, limit) => {
      const snapshot = await read(quote, limit);
      await held;
      return snapshot;
    });

    const plain = service.pairs(10, "liquidity", ["v2", "v3"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await replayPendingGap(repos);
    const confirmed = service.pairs(10, "liquidity", ["v2", "v3"], true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();

    expect(addresses(await confirmed)).toEqual([BEFORE_PARKED, AT_GAP_END, LIVE_V2, LIVE_V3]);
    await plain;
    // It joined the plain build's read.
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("fails only the confirmed builds when the ledger read before a shared pool read fails", async () => {
    const { repos, price } = await setup();
    const service = makeService(repos, {}, price);
    vi.spyOn(repos.ingestGaps, "listAll").mockRejectedValueOnce(new Error("canceling statement due to statement timeout"));
    const read = repos.pairs.listByQuote.bind(repos.pairs);
    const reads = vi.spyOn(repos.pairs, "listByQuote").mockImplementation(async (quote, limit) => {
      // Hold the read open so both builds share it.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return read(quote, limit);
    });

    const [plain, confirmed] = await Promise.allSettled([
      service.pairs(10, "liquidity", ["v2", "v3"]),
      service.pairs(10, "liquidity", ["v2", "v3"], true),
    ]);
    expect(plain.status).toBe("fulfilled");
    expect(confirmed).toMatchObject({ status: "rejected", reason: { message: "canceling statement due to statement timeout" } });
    expect(reads).toHaveBeenCalledTimes(1);

    // The next confirmed build reads the ledger again.
    expect(addresses(await service.pairs(10, "liquidity", ["v2", "v3"], true))).toEqual([LIVE_V2, LIVE_V3]);
  });

  it("leaves a routine skip-ahead out, so a skip near the head does not empty the list", async () => {
    // LogPoller skips ahead whenever a slow stretch leaves the live tail more
    // than 1,500 blocks behind (a restart, a slow flush in the daily
    // host-snapshot window) and records [cursor, target - 400]. Counted, that
    // range gated every pool not traded since the skip, so a build just after
    // one listed nothing at all.
    const { repos, price } = await setup();
    const now = Math.floor(Date.now() / 1000);
    const lp = () => makeService(repos, {}, price).pairs(10, "liquidity", ["v2", "v3"], true);
    const skip = { fromBlock: 500, toBlock: 3_000 };

    await repos.ingestGaps.record({ ...skip, createdTs: now - 60 });
    expect(addresses(await lp())).toEqual([LIVE_V2, LIVE_V3]);

    // Owed for the whole grace period, it counts like any other range.
    await repos.ingestGaps.delete(skip.fromBlock, skip.toBlock);
    await repos.ingestGaps.record({ ...skip, createdTs: now - ROUTINE_SKIP_MAX_AGE_SECONDS });
    expect(await lp()).toEqual([]);

    // So does a fresh range longer than an hour of chain: an outage, not a skip.
    await repos.ingestGaps.delete(skip.fromBlock, skip.toBlock);
    await repos.ingestGaps.record({ fromBlock: 500, toBlock: 500 + ROUTINE_SKIP_MAX_BLOCKS, createdTs: now - 60 });
    expect(await lp()).toEqual([]);
  });

  it("takes a pool back once nothing is owed after it, but never a self-announced one", async () => {
    // The gate goes by last_block. For BEFORE_PARKED, a V3 pool, that says
    // nothing about its balances, which no event writes: correcting those is
    // V3StateRefresher's re-read of the deepest stored V3 pools (see its tests).
    const { repos, price } = await setup();
    await repos.ingestGaps.delete(PENDING_GAP.fromBlock, PENDING_GAP.toBlock);
    await repos.ingestGaps.delete(PARKED_GAP.fromBlock, PARKED_GAP.toBlock);

    const replayed = makeService(repos, {}, price);
    expect(addresses(await replayed.pairs(10, "liquidity", ["v2", "v3"], true))).toEqual([
      BEFORE_PENDING,
      BEFORE_PARKED,
      AT_GAP_END,
      LIVE_V2,
      LIVE_V3,
    ]);
  });
});

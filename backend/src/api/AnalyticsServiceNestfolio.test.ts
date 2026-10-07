import { describe, expect, it } from "vitest";

import type { IRepositories, TokenListingRow } from "../interfaces";
import { makeEnv } from "../test/kit";
import type { DexConfig, LaunchConfig, Pair, Token, TraderPnlRow } from "../types";
import type { PriceService } from "../pricing";
import { AnalyticsService } from "./AnalyticsService";

/**
 * The Nestfolio enrichment of traderPnlBreakdown over the real SQLite
 * adapter: unrealized PnL is positionQty × (price − seen-buys avg cost),
 * null whenever either input is unknown (NEVER 0 — 0 is reserved for closed
 * positions), and the totals disclose partial pricing coverage instead of
 * hiding it. Mirrors the leaderboard clamp policy: no phantom gains.
 */

const WETH = "0x000000000000000000000000000000000000beef";
const TKA = "0x00000000000000000000000000000000000000aa";
const TKB = "0x00000000000000000000000000000000000000bb";
const TKC = "0x00000000000000000000000000000000000000cc";
const TRADER = "0x7777777777777777777777777777777777777777";
const POOL_A = "0x0000000000000000000000000000000000000a0a";
const POOL_B = "0x0000000000000000000000000000000000000b0b";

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

function listing(address: string, primaryPool: string): TokenListingRow {
  return {
    address,
    primaryPool,
    volume24hUsd: 0,
    volume24hNative: 0,
    txns24h: 0,
    priceChange24h: null,
    liquidityUsd: 1_000,
    liquidityNative: null,
    pairCount: 1,
    lastTs: 0,
    updatedAt: 0,
  };
}

/** Lists a token + its primary pool so the mark-price path can spot-price it. */
async function seedListed(repos: IRepositories, entries: Array<{ token: string; pool: string }>): Promise<void> {
  for (const e of entries) await repos.pairs.upsert(pair(e.pool, e.token));
  await repos.tokenListings.replaceAll(entries.map((e) => listing(e.token, e.pool)));
}

function token(address: string, symbol: string): Token {
  return { address, symbol, name: symbol, decimals: 18, totalSupply: "0", firstSeenBlock: 1, logoUrl: null };
}

function pnlRow(over: Partial<TraderPnlRow> & { token: string }): TraderPnlRow {
  return {
    trader: TRADER,
    boughtQty: 0,
    boughtUsd: 0,
    soldQty: 0,
    soldUsd: 0,
    positionQty: 0,
    retiredQty: 0,
    realizedPnl: 0,
    tradeCount: 1,
    pricedTradeCount: 1,
    lastBlock: 10,
    stale: false,
    firstTs: 1_000,
    lastTs: 2_000,
    ...over,
  };
}

function makeService(repos: IRepositories, priceByToken: Record<string, number | null>): AnalyticsService {
  // The breakdown marks to market via the PRIMARY-POOL spot (the token
  // page's own price source) — never the recursive route walk.
  const price = {
    getNativeUsd: async () => 2_000,
    spotPriceUsdFromPair: async (_pair: Pair, t: string) => priceByToken[t.toLowerCase()] ?? null,
  } as unknown as PriceService;
  const dex: DexConfig = {
    factories: [],
    v3Factories: [],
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

describe("AnalyticsService.traderPnlBreakdown (unrealized PnL)", () => {
  it("marks open positions to market and discloses pricing coverage", async () => {
    const { repos } = makeEnv();
    await repos.tokens.upsert(token(TKA, "TKA"));
    // TKA is listed (markable via its primary pool); TKB deliberately is NOT
    // — an unlisted token must stay unpriced no matter what any pool says.
    await seedListed(repos, [{ token: TKA, pool: POOL_A }]);
    await repos.traderPnl.upsertMany([
      // Open + priced: 100 held at avg cost 0.5, live 0.8 → +30 unrealized.
      pnlRow({ token: TKA, boughtQty: 200, boughtUsd: 100, soldQty: 100, soldUsd: 80, positionQty: 100, realizedPnl: 30 }),
      // Open + UNpriced: held, but no live price → null, counted as unpriced.
      pnlRow({ token: TKB, boughtQty: 50, boughtUsd: 25, positionQty: 50 }),
      // Closed: unrealized is genuinely zero, and it never touches pricing.
      pnlRow({ token: TKC, boughtQty: 10, boughtUsd: 10, soldQty: 10, soldUsd: 14, positionQty: 0, realizedPnl: 4 }),
    ]);
    const svc = makeService(repos, { [TKA]: 0.8 });

    const out = await svc.traderPnlBreakdown(TRADER, 25);

    const byToken = new Map(out.tokens.map((t) => [t.token, t]));
    const a = byToken.get(TKA)!;
    expect(a.primaryPool).toBe(POOL_A); // sparkline anchor rides along
    expect(byToken.get(TKB)!.primaryPool).toBeNull(); // unlisted → none
    expect(a.positionQty).toBe(100);
    expect(a.avgCostUsd).toBeCloseTo(0.5, 10);
    expect(a.currentPriceUsd).toBeCloseTo(0.8, 10);
    expect(a.unrealizedPnl).toBeCloseTo(30, 8);

    const b = byToken.get(TKB)!;
    expect(b.currentPriceUsd).toBeNull();
    expect(b.unrealizedPnl).toBeNull(); // unknown, never 0

    const c = byToken.get(TKC)!;
    expect(c.positionQty).toBe(0);
    expect(c.currentPriceUsd).toBeNull();
    expect(c.unrealizedPnl).toBe(0); // closed, genuinely zero

    expect(out.totals.unrealizedPnl).toBeCloseTo(30, 8);
    expect(out.totals.pricedPositions).toBe(1);
    expect(out.totals.unpricedPositions).toBe(1);
  });

  it("reads a position closed by a retirement as unknown, not as closed at zero", async () => {
    // An unpriced sell retired TKB's 50 (2026-10-07 amendment): nothing can
    // say they were sold, so the wallet may still hold them. TKC was closed
    // by priced sells and keeps its genuine zero. Neither is in the open
    // book, so the totals do not move.
    const { repos } = makeEnv();
    // Open first, then rewritten by the flush that retired it: the row's
    // retired inventory must survive the upsert's update path, not only an
    // insert.
    await repos.traderPnl.upsertMany([pnlRow({ token: TKB, boughtQty: 50, boughtUsd: 25, positionQty: 50 })]);
    await repos.traderPnl.upsertMany([
      pnlRow({ token: TKB, boughtQty: 50, boughtUsd: 25, positionQty: 0, retiredQty: 50, tradeCount: 2 }),
      pnlRow({ token: TKC, boughtQty: 10, boughtUsd: 10, soldQty: 10, soldUsd: 14, positionQty: 0, realizedPnl: 4 }),
    ]);
    const svc = makeService(repos, { [TKB]: 1 });

    const out = await svc.traderPnlBreakdown(TRADER, 25);
    const byToken = new Map(out.tokens.map((t) => [t.token, t]));
    expect(byToken.get(TKB)!.unrealizedPnl).toBeNull();
    expect(byToken.get(TKC)!.unrealizedPnl).toBe(0);
    expect(out.totals.unrealizedPnl).toBe(0);
    expect(out.totals.unpricedPositions).toBe(0);
  });

  it("serves null totals when open positions exist but none are priceable", async () => {
    const { repos } = makeEnv();
    await repos.traderPnl.upsertMany([
      pnlRow({ token: TKB, boughtQty: 50, boughtUsd: 25, positionQty: 50 }),
    ]);
    const svc = makeService(repos, {});

    const out = await svc.traderPnlBreakdown(TRADER, 25);
    expect(out.totals.unrealizedPnl).toBeNull();
    expect(out.totals.pricedPositions).toBe(0);
    expect(out.totals.unpricedPositions).toBe(1);
  });

  it("serves zero unrealized for a trader holding nothing", async () => {
    const { repos } = makeEnv();
    await repos.traderPnl.upsertMany([
      pnlRow({ token: TKC, boughtQty: 10, boughtUsd: 10, soldQty: 10, soldUsd: 14, positionQty: 0, realizedPnl: 4 }),
    ]);
    const svc = makeService(repos, {});

    const out = await svc.traderPnlBreakdown(TRADER, 25);
    expect(out.totals.unrealizedPnl).toBe(0);
    expect(out.totals.pricedPositions).toBe(0);
    expect(out.totals.unpricedPositions).toBe(0);
  });

  it("prices the unrealized total beyond the visible page (open book, not page)", async () => {
    const { repos } = makeEnv();
    await seedListed(repos, [{ token: TKB, pool: POOL_B }]);
    // Page limit 1 will show only TKA (biggest |realized|); TKB's open
    // position must STILL be counted in the totals' open book.
    await repos.traderPnl.upsertMany([
      pnlRow({ token: TKA, boughtQty: 200, boughtUsd: 100, soldQty: 200, soldUsd: 300, positionQty: 0, realizedPnl: 200 }),
      pnlRow({ token: TKB, boughtQty: 50, boughtUsd: 25, positionQty: 50 }),
    ]);
    const svc = makeService(repos, { [TKB]: 1 });

    const out = await svc.traderPnlBreakdown(TRADER, 1);
    expect(out.tokens).toHaveLength(1);
    expect(out.tokens[0].token).toBe(TKA);
    // 50 × (1 − 0.5) = 25 from the off-page TKB position.
    expect(out.totals.unrealizedPnl).toBeCloseTo(25, 8);
    expect(out.totals.pricedPositions).toBe(1);
  });
});

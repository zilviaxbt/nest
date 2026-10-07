import { afterEach, describe, expect, it } from "vitest";

import { AnalyticsService } from "./AnalyticsService";
import type { IRepositories } from "../interfaces";
import type { TraderLeaderboardRow } from "../types";

/**
 * The demo pin is temporary scaffolding, but its GUARDRAIL is not optional:
 * a fabricated row on a board whose whole claim is "verified on-chain, every
 * number has a receipt" must reach the UI carrying `demo: true`, or it is
 * indistinguishable from a real trading result under a real person's name.
 *
 * This shipped broken once — the pin worked and the flag was dropped by the
 * row mapping, so production briefly served an unmarked invented #1.
 */

const PIN = "0x821225a238d9748f7f8ade72a44a8d0756e03454";

function boardRow(over: Partial<TraderLeaderboardRow> = {}): TraderLeaderboardRow {
  return {
    trader: "0x1111111111111111111111111111111111111111",
    realizedPnl: 1000,
    volumeUsd: 5000,
    tradeCount: 10,
    pricedTradeCount: 9,
    tokenCount: 3,
    winTokens: 2,
    lossTokens: 1,
    lastTs: 1_700_000_000,
    computedTs: 1_700_000_000,
    automatedReason: null,
    ...over,
  };
}

function service(rows: TraderLeaderboardRow[]): AnalyticsService {
  const repos = {
    traderPnl: {
      leaderboard: async () => rows,
      leaderboardComputedTs: async () => 1_700_000_000,
      countAutomated: async () => 0,
    },
  } as unknown as IRepositories;
  // Same config fixture shape as AnalyticsServiceLaunches.test.ts — the
  // constructor reads several DEX fields eagerly.
  const dex = {
    factories: [],
    v3Factories: [],
    trustedFactories: [],
    poolProvenance: "observe",
    v3RefreshIntervalMs: 0,
    v3RefreshMaxPools: 0,
    v4PoolManagers: [],
    v4Disabled: false,
    wrappedNative: "0x0000000000000000000000000000000000000000",
    stablecoins: [],
    minLiquidityNative: 0,
    minMarketCapLiquidityUsd: 0,
    maxMarketCapUsd: 1e15,
    listedQuotes: [],
    excludeStableBases: false,
    minListingLiquidityUsd: 0,
  } as never;
  const launch = {
    factories: [],
    launchpadUrl: "",
    graduationTargetNative: 1,
    lookbackBlocks: 0,
    synthDisabled: true,
  } as never;
  return new AnalyticsService(repos, { tokenPriceUsd: async () => null } as never, dex, launch);
}

describe("Top Traders demo pin", () => {
  afterEach(() => {
    delete process.env.TRADER_BOARD_DEMO_PIN;
  });

  it("is absent unless the env names an address — production must be clean by default", async () => {
    const out = await service([boardRow()]).traderLeaderboard(10);
    expect(out.rows).toHaveLength(1);
    expect(out.rows.every((r) => r.demo !== true)).toBe(true);
  });

  it("pins at #1 and the row REACHES THE CALLER flagged demo", async () => {
    process.env.TRADER_BOARD_DEMO_PIN = PIN;
    const out = await service([boardRow()]).traderLeaderboard(10);
    expect(out.rows[0]?.trader).toBe(PIN);
    // The whole point. Dropping this in the mapping is the bug that shipped.
    expect(out.rows[0]?.demo).toBe(true);
    // ...and only the pinned row is marked.
    expect(out.rows.slice(1).every((r) => r.demo !== true)).toBe(true);
  });

  it("never lets the pinned wallet appear twice", async () => {
    process.env.TRADER_BOARD_DEMO_PIN = PIN;
    const out = await service([boardRow({ trader: PIN, realizedPnl: 5 })]).traderLeaderboard(10);
    expect(out.rows.filter((r) => r.trader.toLowerCase() === PIN)).toHaveLength(1);
  });

  it("respects the limit so pinning cannot overflow the page", async () => {
    process.env.TRADER_BOARD_DEMO_PIN = PIN;
    const rows = Array.from({ length: 5 }, (_, i) =>
      boardRow({ trader: `0x${String(i).repeat(40)}`.slice(0, 42) }),
    );
    const out = await service(rows).traderLeaderboard(3);
    expect(out.rows).toHaveLength(3);
    expect(out.rows[0]?.demo).toBe(true);
  });
});

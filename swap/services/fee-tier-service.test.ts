import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeeTierService } from "./fee-tier-service";
import type { NestHolding, NestHoldingsService } from "./nest-holdings-service";
import { NEST_FEE_TIERS, resetSwapConfigCache } from "../config/swap-config";

const WALLET = "0x1111111111111111111111111111111111111111";
const NEST_TOKEN = "0x020bfc650a365f8bb26819deaabf3e21291018b4";

/**
 * Characterization tests for the SERVICE that maps a wallet's $NEST valuation to
 * the fee actually charged. The ladder itself (thresholds, bps monotonicity,
 * hard cap) is covered at domain level in swap-domain.test.ts — these tests pin
 * how the service places real holdings values onto that ladder, and every
 * fallback path that must end in "charge the standard fee".
 */

/** Holdings stub scripted per test — never touches RPC or the price API. */
function stubHoldings(holding: NestHolding) {
  const getHoldingUsd = vi.fn(async () => holding);
  return {
    holdings: { getHoldingUsd } as unknown as NestHoldingsService,
    getHoldingUsd,
  };
}

function worth(usdValue: number | null, balance = 0, priceUsd: number | null = null): NestHolding {
  return { balance, priceUsd, usdValue };
}

describe("FeeTierService", () => {
  beforeEach(() => {
    resetSwapConfigCache();
    // A configured $NEST token is what turns the discount program on.
    process.env.NEST_TOKEN_ADDRESS = NEST_TOKEN;
  });

  afterEach(() => {
    resetSwapConfigCache();
    delete process.env.NEST_TOKEN_ADDRESS;
  });

  it("defaults to Tier 1 without a wallet and never evaluates holdings", async () => {
    const { holdings, getHoldingUsd } = stubHoldings(worth(1_000_000));
    const res = await new FeeTierService(holdings).resolve(undefined);

    expect(res.tier).toBe(1);
    expect(res.bps).toBe(30);
    // The program is on (token configured) — this wallet just isn't identified.
    expect(res.discountEnabled).toBe(true);
    expect(res.holdingUsd).toBeNull();
    expect(res.holdingBalance).toBeNull();
    expect(res.nestPriceUsd).toBeNull();
    expect(getHoldingUsd).not.toHaveBeenCalled();
  });

  it("disables the discount when NEST_TOKEN_ADDRESS is unset and skips the holdings read", async () => {
    delete process.env.NEST_TOKEN_ADDRESS;
    resetSwapConfigCache();
    const { holdings, getHoldingUsd } = stubHoldings(worth(1_000_000));
    const res = await new FeeTierService(holdings).resolve(WALLET);

    // Even a wallet that WOULD qualify pays the standard fee: holdings cannot be
    // valued without a configured token, and we never grant an unverifiable
    // discount.
    expect(res.tier).toBe(1);
    expect(res.bps).toBe(30);
    expect(res.discountEnabled).toBe(false);
    expect(getHoldingUsd).not.toHaveBeenCalled();
  });

  it("places holdings on the ladder with inclusive lower bounds at every boundary", async () => {
    // One below / exactly at / one above each threshold of the code-defined
    // ladder ($100 / $500 / $1000 / $5000). "Exactly at" qualifies (>=).
    const cases: Array<{ usd: number; tier: number; bps: number }> = [
      { usd: 0, tier: 1, bps: 30 },
      { usd: 99.99, tier: 1, bps: 30 },
      { usd: 100, tier: 2, bps: 25 },
      { usd: 100.01, tier: 2, bps: 25 },
      { usd: 499.99, tier: 2, bps: 25 },
      { usd: 500, tier: 3, bps: 20 },
      { usd: 500.01, tier: 3, bps: 20 },
      { usd: 999.99, tier: 3, bps: 20 },
      { usd: 1000, tier: 4, bps: 15 },
      { usd: 1000.01, tier: 4, bps: 15 },
      { usd: 4999.99, tier: 4, bps: 15 },
      { usd: 5000, tier: 5, bps: 10 },
      { usd: 5000.01, tier: 5, bps: 10 },
    ];
    for (const c of cases) {
      const { holdings } = stubHoldings(worth(c.usd));
      const res = await new FeeTierService(holdings).resolve(WALLET);
      expect({ usd: c.usd, tier: res.tier, bps: res.bps }).toEqual(c);
    }
  });

  it("treats a $0 valuation as known (holdingUsd 0), not as an unknown value", async () => {
    const { holdings } = stubHoldings(worth(0, 0, 1.25));
    const res = await new FeeTierService(holdings).resolve(WALLET);

    expect(res.tier).toBe(1);
    // 0 is a real answer ("holds nothing"), distinct from null ("could not tell").
    expect(res.holdingUsd).toBe(0);
    expect(res.nestPriceUsd).toBe(1.25);
  });

  it("reports balance, price and the next tier up for progress display", async () => {
    const { holdings } = stubHoldings(worth(250, 500, 0.5));
    const res = await new FeeTierService(holdings).resolve(WALLET);

    expect(res.tier).toBe(2);
    expect(res.percent).toBe("0.25");
    expect(res.holdingUsd).toBe(250);
    expect(res.holdingBalance).toBe(500);
    expect(res.nestPriceUsd).toBe(0.5);
    expect(res.tiers).toHaveLength(NEST_FEE_TIERS.length);
    expect(res.nextTier?.tier).toBe(3);
    expect(res.nextTier?.minUsd).toBe(500);
  });

  it("reports no next tier at the top of the ladder", async () => {
    const { holdings } = stubHoldings(worth(1_000_000));
    const res = await new FeeTierService(holdings).resolve(WALLET);

    expect(res.tier).toBe(5);
    expect(res.bps).toBe(10);
    expect(res.nextTier).toBeNull();
  });

  it("falls back to Tier 1 when the valuation is unknown, still surfacing what was learned", async () => {
    // NestHoldingsService could read the balance but not price it (usdValue null).
    const { holdings } = stubHoldings(worth(null, 12.5, null));
    const res = await new FeeTierService(holdings).resolve(WALLET);

    expect(res.tier).toBe(1);
    expect(res.bps).toBe(30);
    expect(res.holdingUsd).toBeNull();
    // Balance and price pass through for display even when the tier defaulted.
    expect(res.holdingBalance).toBe(12.5);
    expect(res.nestPriceUsd).toBeNull();
  });

  it("places a negative or NaN valuation in Tier 1 (standard fee)", async () => {
    // CHARACTERIZATION: NestHoldingsService cannot produce these today (price
    // must be finite and > 0, balance >= 0), but the placement loop's
    // `usd >= minUsd` comparison means both fail every threshold — including
    // Tier 1's minUsd of 0 for NaN — and the index stays at 0. Defensive and
    // correct: a nonsensical valuation never earns a discount.
    for (const usd of [-5, Number.NaN]) {
      const { holdings } = stubHoldings(worth(usd));
      const res = await new FeeTierService(holdings).resolve(WALLET);
      expect(res.tier).toBe(1);
      expect(res.bps).toBe(30);
    }
  });

  it("never charges above the standard fee or below zero for any valuation", async () => {
    const standardBps = NEST_FEE_TIERS[0]!.bps;
    const sweep = [-1, 0, 0.01, 42, 99, 100, 777, 4999, 5000, 1e9, Number.MAX_SAFE_INTEGER, Infinity];
    for (const usd of sweep) {
      const { holdings } = stubHoldings(worth(usd));
      const res = await new FeeTierService(holdings).resolve(WALLET);
      // Higher holdings may only ever lower the fee, never raise it — and a
      // "discount" can never invert into a negative fee.
      expect(res.bps).toBeGreaterThanOrEqual(0);
      expect(res.bps).toBeLessThanOrEqual(standardBps);
    }
  });

  it("charges the standard fee when the holdings service rejects, instead of failing the quote", async () => {
    // NestHoldingsService is written to return the EMPTY holding rather than
    // throw, but the fee tier must not depend on every future implementation
    // honoring that: QuoteService.createQuote awaits resolve() unguarded, so a
    // rejection here used to fail quote creation outright. Unknown holdings
    // charge the standard fee — they never deny service and never discount.
    const getHoldingUsd = vi.fn(async () => {
      throw new Error("rpc exploded");
    });
    const svc = new FeeTierService({ getHoldingUsd } as unknown as NestHoldingsService);
    const res = await svc.resolve(WALLET);
    expect(res.tier).toBe(1);
    expect(res.holdingUsd).toBeNull();
    expect(res.bps).toBe(res.tiers[0]!.bps);
  });
});

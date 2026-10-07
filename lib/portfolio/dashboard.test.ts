import { describe, expect, it } from "vitest";

import {
  buildNumbersStrip,
  buildPulseSplit,
  mergePositions,
  pickMovers,
  type BalanceInput,
  type NftHoldingInput,
  type PnlTokenInput,
  type PnlTotalsInput,
} from "./dashboard";

const TKA = "0x00000000000000000000000000000000000000aa";
const TKB = "0x00000000000000000000000000000000000000bb";
const TKC = "0x00000000000000000000000000000000000000cc";

function bal(over: Partial<BalanceInput> & { assetId: string }): BalanceInput {
  return { symbol: "T", balance: 1, ...over };
}

function pnl(over: Partial<PnlTokenInput> & { token: string }): PnlTokenInput {
  return {
    symbol: "T",
    logoUrl: null,
    realizedPnl: 0,
    positionQty: 0,
    avgCostUsd: null,
    currentPriceUsd: null,
    unrealizedPnl: null,
    stale: false,
    ...over,
  };
}

function nft(over: Partial<NftHoldingInput> & { contract: string }): NftHoldingInput {
  return {
    name: null,
    coverImage: null,
    heldCount: 1,
    floorNative: null,
    floorSource: null,
    estValueNative: null,
    ...over,
  };
}

describe("mergePositions", () => {
  it("merges balances with PnL rows by address; balance without a PnL row keeps nulls", () => {
    const out = mergePositions(
      [
        bal({ assetId: TKA, symbol: "TKA", balance: 100, priceUsd: 0.8, valueUsd: 80 }),
        bal({ assetId: TKB, symbol: "TKB", balance: 5, priceUsd: 2, valueUsd: 10 }),
      ],
      [
        pnl({
          token: TKA.toUpperCase(), // case-insensitive join
          realizedPnl: 30,
          positionQty: 100,
          avgCostUsd: 0.5,
          currentPriceUsd: 0.8,
          unrealizedPnl: 30,
        }),
      ],
      { [TKA]: 0.25 },
    );
    expect(out.map((p) => p.token)).toEqual([TKA, TKB]); // biggest value first
    const a = out[0];
    expect(a.realizedPnl).toBe(30);
    expect(a.unrealizedPnl).toBe(30);
    expect(a.gainPct).toBeCloseTo(0.6, 10); // 30 / (100 × 0.5)
    expect(a.change24h).toBe(0.25);
    const b = out[1];
    // Never traded through the engine: unknown PnL is null, never 0.
    expect(b.realizedPnl).toBeNull();
    expect(b.unrealizedPnl).toBeNull();
    expect(b.gainPct).toBeNull();
    expect(b.engineOnly).toBe(false);
  });

  it("surfaces an open engine position missing from the capped balance list", () => {
    const out = mergePositions(
      [],
      [
        pnl({
          token: TKC,
          symbol: "TKC",
          positionQty: 50,
          avgCostUsd: 0.5,
          currentPriceUsd: 1,
          unrealizedPnl: 25,
        }),
        pnl({ token: TKB, positionQty: 0, realizedPnl: 4 }), // closed → not resurrected
      ],
    );
    expect(out).toHaveLength(1);
    expect(out[0].token).toBe(TKC);
    expect(out[0].engineOnly).toBe(true);
    expect(out[0].qty).toBe(50);
    expect(out[0].valueUsd).toBe(50); // engine qty × live price
  });

  it("reads unrealized as unknown when the wallet holds a token the engine has closed", () => {
    // An unpriced sell retires the engine's position (2026-10-07) and plain
    // transfers never reach it, so a still-held token can sit on a closed
    // engine row whose unrealized is the API's "closed = 0". That zero is the
    // engine's book, not this balance: unknown, never a fake 0.
    const out = mergePositions(
      [bal({ assetId: TKA, balance: 100, priceUsd: 2, valueUsd: 200 })],
      [pnl({ token: TKA, realizedPnl: 12, positionQty: 0, avgCostUsd: 1, unrealizedPnl: 0 })],
    );
    expect(out[0].unrealizedPnl).toBeNull();
    expect(out[0].gainPct).toBeNull();
    // What IS known stays: realized history, and value from the wallet's truth.
    expect(out[0].realizedPnl).toBe(12);
    expect(out[0].avgCostUsd).toBe(1);
    expect(out[0].valueUsd).toBe(200);
  });

  it("keeps the true zero for a closed position the wallet no longer holds", () => {
    const out = mergePositions(
      [bal({ assetId: TKA, balance: 0, priceUsd: 2, valueUsd: 0 })],
      [pnl({ token: TKA, realizedPnl: 12, positionQty: 0, avgCostUsd: 1, unrealizedPnl: 0 })],
    );
    expect(out[0].unrealizedPnl).toBe(0);
  });

  it("values a balance from qty × price when the API sent no valueUsd", () => {
    const out = mergePositions(
      [bal({ assetId: TKA, balance: 10, priceUsd: 3 })],
      [],
    );
    expect(out[0].valueUsd).toBe(30);
    // And stays null when no price exists anywhere.
    const unpriced = mergePositions([bal({ assetId: TKB, balance: 10 })], []);
    expect(unpriced[0].valueUsd).toBeNull();
  });
});

describe("buildNumbersStrip", () => {
  const totals: PnlTotalsInput = {
    realizedPnl: 100,
    unrealizedPnl: 30,
    pricedPositions: 1,
    unpricedPositions: 1,
  };

  it("aggregates values, day gain, and cost basis; converts NFT floors at ETH/USD", () => {
    const positions = mergePositions(
      [
        bal({ assetId: TKA, balance: 100, valueUsd: 110, priceUsd: 1.1 }),
        bal({ assetId: TKB, balance: 5, valueUsd: 50, priceUsd: 10 }),
      ],
      [pnl({ token: TKA, positionQty: 100, avgCostUsd: 0.5, currentPriceUsd: 1.1, unrealizedPnl: 60 })],
      { [TKA]: 0.1 }, // +10% → previous value 100, delta +10
    );
    const strip = buildNumbersStrip(
      positions,
      [nft({ contract: "0xn1", heldCount: 2, floorNative: 0.5, estValueNative: 1 })],
      totals,
      2_000,
    );
    expect(strip.tokensValueUsd).toBe(160);
    expect(strip.nftValueUsd).toBe(2_000); // 1 ETH est × $2k
    expect(strip.netWorthUsd).toBe(2_160);
    expect(strip.dayChangeUsd).toBeCloseTo(10, 8);
    expect(strip.dayChangePct).toBeCloseTo(0.1, 8); // vs the KNOWN-change slice only
    expect(strip.costBasisUsd).toBeCloseTo(50, 8); // 100 × 0.5
    expect(strip.realizedPnl).toBe(100);
    expect(strip.unrealizedPnl).toBe(30);
    expect(strip.unpricedPositions).toBe(1);
  });

  it("leaves a held-but-closed token out of cost basis", () => {
    // Its engine position is closed, so wallet qty × lifetime avg cost is not
    // the cost of anything the engine tracks as open; counting it inflated the
    // strip's "open positions, seen buys" basis.
    const positions = mergePositions(
      [
        bal({ assetId: TKA, balance: 100, valueUsd: 110, priceUsd: 1.1 }),
        bal({ assetId: TKB, balance: 40, valueUsd: 80, priceUsd: 2 }),
      ],
      [
        pnl({ token: TKA, positionQty: 100, avgCostUsd: 0.5, currentPriceUsd: 1.1, unrealizedPnl: 60 }),
        pnl({ token: TKB, positionQty: 0, avgCostUsd: 3, unrealizedPnl: 0 }),
      ],
    );
    const strip = buildNumbersStrip(positions, [], totals, null);
    expect(strip.costBasisUsd).toBeCloseTo(50, 8); // TKA's 100 × 0.5 only, not + 40 × 3
  });

  it("keeps unknowns null and true-empties zero", () => {
    // Empty wallet: value is genuinely 0, PnL unknown without totals.
    const empty = buildNumbersStrip([], [], null, null);
    expect(empty.tokensValueUsd).toBe(0);
    expect(empty.nftValueUsd).toBe(0);
    expect(empty.netWorthUsd).toBe(0);
    expect(empty.dayChangeUsd).toBeNull();
    expect(empty.realizedPnl).toBeNull();
    expect(empty.costBasisUsd).toBeNull();

    // Held but unvaluable: null, never a fake zero.
    const dark = buildNumbersStrip(
      mergePositions([bal({ assetId: TKA, balance: 10 })], []),
      [nft({ contract: "0xn1" })], // no floor
      null,
      2_000,
    );
    expect(dark.tokensValueUsd).toBeNull();
    expect(dark.nftValueUsd).toBeNull();
    expect(dark.netWorthUsd).toBeNull();

    // NFTs with a floor but no ETH/USD rate cannot be USD-valued.
    const noRate = buildNumbersStrip(
      [],
      [nft({ contract: "0xn1", estValueNative: 1, floorNative: 0.5 })],
      null,
      null,
    );
    expect(noRate.nftValueUsd).toBeNull();
    expect(noRate.netWorthUsd).toBe(0); // tokens side is a true 0 (no tokens)
  });
});

describe("pickMovers", () => {
  it("ranks by |change| × value so big bags outrank swinging dust", () => {
    const positions = mergePositions(
      [
        bal({ assetId: TKA, symbol: "BIG", balance: 1, valueUsd: 10_000, priceUsd: 1 }),
        bal({ assetId: TKB, symbol: "DUST", balance: 1, valueUsd: 10, priceUsd: 1 }),
        bal({ assetId: TKC, symbol: "FLAT", balance: 1, valueUsd: 500, priceUsd: 1 }),
      ],
      [],
      { [TKA]: -0.02, [TKB]: 0.8, [TKC]: 0 },
    );
    const movers = pickMovers(positions, 6);
    // BIG: 200 weight; DUST: 8; FLAT excluded (0 change).
    expect(movers.map((m) => m.symbol)).toEqual(["BIG", "DUST"]);
  });

  it("excludes unvalued and unknown-change positions", () => {
    const positions = mergePositions([bal({ assetId: TKA, balance: 10 })], [], {});
    expect(pickMovers(positions)).toEqual([]);
  });

  it("never lists dust below the movers floor, whatever its swing", () => {
    const positions = mergePositions(
      [bal({ assetId: TKA, symbol: "DUST", balance: 1, valueUsd: 0.5, priceUsd: 0.5 })],
      [],
      { [TKA]: 5 }, // +500% on fifty cents — still noise
    );
    expect(pickMovers(positions)).toEqual([]);
  });
});

describe("buildPulseSplit", () => {
  it("splits the valued whole and reports null share when nothing is valued", () => {
    const strip = buildNumbersStrip([], [], null, null);
    expect(buildPulseSplit(strip)).toEqual({ tokensUsd: 0, nftUsd: 0, tokensShare: null });

    const positions = mergePositions(
      [bal({ assetId: TKA, balance: 1, valueUsd: 750, priceUsd: 750 })],
      [],
    );
    const full = buildNumbersStrip(
      positions,
      [nft({ contract: "0xn1", estValueNative: 0.125 })],
      null,
      2_000,
    );
    expect(buildPulseSplit(full)).toEqual({ tokensUsd: 750, nftUsd: 250, tokensShare: 0.75 });
  });
});

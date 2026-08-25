import { describe, expect, it } from "vitest";
import {
  parseCoverage,
  ammChip,
  buildLeaderboardQuery,
  collectionLabel,
  floorCell,
  floorSourceMeta,
  formatCount,
  formatNativeAmount,
  formatShare,
  parseLeaderboardPayload,
  shortContract,
  standardChip,
  washChip,
  washReasonExplanation,
} from "./leaderboard";

describe("buildLeaderboardQuery", () => {
  it("defaults to the design's anti-wash view: 24h window, unique_buyers desc", () => {
    expect(buildLeaderboardQuery()).toBe(
      "window=24h&sort=unique_buyers&dir=desc&limit=100&offset=0",
    );
  });

  it("carries explicit window/sort/dir/limit/offset", () => {
    expect(
      buildLeaderboardQuery({ window: "7d", sort: "volume_native", dir: "asc", limit: 50, offset: 100 }),
    ).toBe("window=7d&sort=volume_native&dir=asc&limit=50&offset=100");
  });

  it("adds all=1 only when the long tail is requested", () => {
    expect(buildLeaderboardQuery({ all: true })).toContain("all=1");
    expect(buildLeaderboardQuery({ all: false })).not.toContain("all=");
    expect(buildLeaderboardQuery({})).not.toContain("all=");
  });
});

describe("floorCell — never a floor without its source", () => {
  it("returns value + source when both are present and recognized", () => {
    expect(floorCell({ floor_native: 1.25, floor_source: "listing" })).toEqual({
      value: 1.25,
      source: "listing",
    });
    expect(floorCell({ floor_native: "0.4", floor_source: "last_sale" })).toEqual({
      value: 0.4,
      source: "last_sale",
    });
  });

  it("suppresses a floor whose source is missing", () => {
    expect(floorCell({ floor_native: 1.25, floor_source: null })).toBeNull();
    expect(floorCell({ floor_native: 1.25 })).toBeNull();
  });

  it("suppresses a floor whose source is unrecognized", () => {
    expect(floorCell({ floor_native: 1.25, floor_source: "oracle" })).toBeNull();
  });

  it("suppresses non-finite floors even with a valid source", () => {
    expect(floorCell({ floor_native: "not-a-number", floor_source: "listing" })).toBeNull();
    expect(floorCell({ floor_native: null, floor_source: "listing" })).toBeNull();
  });
});

describe("floorSourceMeta", () => {
  it("listing = solid dot, live-listings title", () => {
    expect(floorSourceMeta("listing")).toEqual({
      glyph: "solid",
      title: "Floor from live listings",
    });
  });

  it("last_sale = hollow dot, honest no-listings title", () => {
    expect(floorSourceMeta("last_sale")).toEqual({
      glyph: "hollow",
      title: "Lowest recent sale — no listings read",
    });
  });
});

describe("washChip — threshold and explanations", () => {
  it("stays silent below 0.5 and when the score is missing", () => {
    expect(washChip({ wash_score: 0.49, wash_reasons: ["self-trades"] })).toBeNull();
    expect(washChip({ wash_score: null })).toBeNull();
    expect(washChip({})).toBeNull();
    expect(washChip({ wash_score: "junk" })).toBeNull();
  });

  it("fires at exactly 0.5 and above, including string scores", () => {
    expect(washChip({ wash_score: 0.5 })?.score).toBe(0.5);
    expect(washChip({ wash_score: "0.9" })?.score).toBe(0.9);
  });

  it("maps known detector names to human sentences", () => {
    const chip = washChip({
      wash_score: 0.8,
      wash_reasons: ["self-trades", "round-trips", "off-tape prices", "provenance_cycles"],
    });
    expect(chip?.reasons).toHaveLength(4);
    expect(chip?.reasons[0].explanation).toMatch(/same wallet on both sides/);
    expect(chip?.reasons[1].explanation).toMatch(/bounce between the same small set/);
    expect(chip?.reasons[2].explanation).toMatch(/trading tape/);
    expect(chip?.reasons[3].explanation).toMatch(/repeating cycle of wallets/);
  });

  it("gives unknown detectors an honest fallback line and keeps the name", () => {
    const chip = washChip({ wash_score: 0.7, wash_reasons: ["mystery-metric"] });
    expect(chip?.reasons[0]).toEqual({
      name: "mystery-metric",
      explanation: "Flagged by the mystery-metric detector.",
    });
  });

  it("tolerates a score without reasons", () => {
    expect(washChip({ wash_score: 0.6 })?.reasons).toEqual([]);
    expect(washChip({ wash_score: 0.6, wash_reasons: ["", "  "] })?.reasons).toEqual([]);
  });
});

describe("washReasonExplanation normalization", () => {
  it("accepts hyphens, underscores, spaces and case variants", () => {
    const expected = washReasonExplanation("self-trades");
    expect(washReasonExplanation("Self_Trades")).toBe(expected);
    expect(washReasonExplanation("SELF TRADES")).toBe(expected);
  });
});

describe("ammChip", () => {
  it("only exists when AMM volume is positive", () => {
    expect(ammChip({ amm_volume_native: 0 })).toBeNull();
    expect(ammChip({ amm_volume_native: null })).toBeNull();
    expect(ammChip({})).toBeNull();
    expect(ammChip({ amm_volume_native: 3.2, amm_swap_count: 12 })).toEqual({
      volume: 3.2,
      swaps: 12,
    });
  });

  it("keeps volume with an unknown swap count", () => {
    expect(ammChip({ amm_volume_native: "1.5" })).toEqual({ volume: 1.5, swaps: null });
  });
});

describe("parseLeaderboardPayload", () => {
  const row = { contract: "0xabc", name: "Moon Birds", sale_count: 40 };

  it("accepts a bare array and rows/items/collections/data envelopes", () => {
    for (const payload of [
      [row],
      { rows: [row] },
      { items: [row] },
      { collections: [row] },
      { data: [row] },
    ]) {
      const parsed = parseLeaderboardPayload(payload);
      expect(parsed).toHaveLength(1);
      expect(parsed[0].contract).toBe("0xabc");
    }
  });

  it("drops malformed rows instead of failing the page", () => {
    const parsed = parseLeaderboardPayload([row, { name: "no contract" }, null, 42]);
    expect(parsed).toHaveLength(1);
  });

  it("passes unknown fields through (schema is .passthrough)", () => {
    const parsed = parseLeaderboardPayload([{ ...row, brand_new_field: "kept" }]);
    expect((parsed[0] as Record<string, unknown>).brand_new_field).toBe("kept");
  });

  it("flattens the backend's REAL wire shape: camelCase stats nested under `window`", () => {
    // Verbatim shape from GET /explorer/nft/collections at go-live 2026-08-22.
    // The parallel-built halves disagreed on the contract; every stat rendered
    // as an em dash because the all-optional schema 'succeeded' on name-only
    // rows. This payload is the regression pin.
    const wire = {
      enabled: true,
      windowSec: 86400,
      items: [
        {
          contract: "0x5b52b71517c8f843d2eb87b5328b24b553a6716d",
          name: null,
          symbol: null,
          standard: "erc721",
          holderCount: 877,
          lifetimeSales: 8045,
          window: {
            windowSec: 86400,
            saleCount: 8045,
            volumeNative: 8.2015,
            ammCount: 0,
            ammVolumeNative: 0,
            uniqueBuyers: 998,
            uniqueSellers: 1160,
            medianNative: 0.000999,
            floorNative: 0.0003,
            floorSource: "last_sale",
            holders: 877,
            top10Share: 0.3024,
            washScore: 0.986,
            washReasons: ["self_trade", "round_trip"],
          },
        },
      ],
    };
    const [r] = parseLeaderboardPayload(wire);
    expect(r.sale_count).toBe(8045);
    expect(r.unique_buyers).toBe(998);
    expect(r.volume_native).toBe(8.2015);
    expect(r.median_native).toBe(0.000999);
    expect(r.floor_native).toBe(0.0003);
    expect(r.floor_source).toBe("last_sale");
    expect(r.holders).toBe(877);
    expect(r.top10_share).toBe(0.3024);
    expect(r.wash_score).toBe(0.986);
    expect(r.wash_reasons).toEqual(["self_trade", "round_trip"]);
  });

  it("prefers flat snake_case fields when both shapes are present", () => {
    const [r] = parseLeaderboardPayload([
      { contract: "0xabc", sale_count: 7, window: { saleCount: 999 } },
    ]);
    expect(r.sale_count).toBe(7);
  });

  it("falls back to top-level holderCount when window carries no holders", () => {
    const [r] = parseLeaderboardPayload([
      { contract: "0xabc", holderCount: 42, window: { saleCount: 1 } },
    ]);
    expect(r.holders).toBe(42);
  });

  it("returns empty for unrecognizable payloads", () => {
    expect(parseLeaderboardPayload(null)).toEqual([]);
    expect(parseLeaderboardPayload("nope")).toEqual([]);
    expect(parseLeaderboardPayload({ weird: true })).toEqual([]);
  });
});

describe("identity helpers", () => {
  it("collectionLabel falls back name → symbol → short contract", () => {
    const contract = "0x1234567890abcdef1234567890abcdef12345678";
    expect(collectionLabel({ contract, name: "Moon Birds", symbol: "MB" })).toBe("Moon Birds");
    expect(collectionLabel({ contract, name: "  ", symbol: "MB" })).toBe("MB");
    expect(collectionLabel({ contract })).toBe(shortContract(contract));
  });

  it("standardChip normalizes the two ERC standards and passes others through", () => {
    expect(standardChip("erc721")).toBe("ERC-721");
    expect(standardChip("ERC-721")).toBe("ERC-721");
    expect(standardChip("721")).toBe("ERC-721");
    expect(standardChip("erc_1155")).toBe("ERC-1155");
    expect(standardChip("cryptopunks")).toBe("CRYPTOPUNKS");
    expect(standardChip(null)).toBeNull();
    expect(standardChip("  ")).toBeNull();
  });
});

describe("number formatting — null means an em dash, never NaN", () => {
  it("formatCount", () => {
    expect(formatCount(null)).toBeNull();
    expect(formatCount("junk")).toBeNull();
    expect(formatCount(0)).toBe("0");
    expect(formatCount(1234)).toBe("1,234");
    expect(formatCount(45_600)).toBe("45.6K");
    expect(formatCount(2_500_000)).toBe("2.50M");
  });

  it("formatNativeAmount", () => {
    expect(formatNativeAmount(null)).toBeNull();
    expect(formatNativeAmount(undefined)).toBeNull();
    expect(formatNativeAmount("junk")).toBeNull();
    expect(formatNativeAmount(0)).toBe("0");
    expect(formatNativeAmount(0.0004)).toBe("<0.001");
    expect(formatNativeAmount(0.25)).toBe("0.250");
    expect(formatNativeAmount("12.5")).toBe("12.5");
    expect(formatNativeAmount(1234)).toBe("1.23K");
    expect(formatNativeAmount(2_500_000)).toBe("2.50M");
  });

  it("formatShare reads <=1 as a fraction and larger values as percent", () => {
    expect(formatShare(null)).toBeNull();
    expect(formatShare(-0.2)).toBeNull();
    expect(formatShare(0.62)).toBe("62%");
    expect(formatShare(1)).toBe("100%");
    expect(formatShare(62)).toBe("62%");
    expect(formatShare(7.25)).toBe("7.3%");
    expect(formatShare(140)).toBe("100%");
  });
});

describe("parseCoverage — the header counter never guesses", () => {
  it("accepts well-formed coverage and rejects impossible splits", () => {
    expect(parseCoverage({ coverage: { salesIndexed: 100, venueAttributed: 80, computedTs: 5 } })).toEqual({
      salesIndexed: 100, venueAttributed: 80, computedTs: 5,
    });
    // attributed > total is impossible — render nothing over a wrong claim.
    expect(parseCoverage({ coverage: { salesIndexed: 10, venueAttributed: 20 } })).toBeNull();
    expect(parseCoverage({ coverage: null })).toBeNull();
    expect(parseCoverage({})).toBeNull();
    expect(parseCoverage({ coverage: { salesIndexed: "1.4M", venueAttributed: 3 } })).toBeNull();
  });
});

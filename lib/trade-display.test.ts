import { describe, expect, it } from "vitest";
import type { Trade } from "@/lib/types";
import { dedupeTrades, tradeRowKey, tradeSizeTier } from "./trade-display";

function trade(overrides: Partial<Trade> = {}): Trade {
  return {
    tx_number: "0xabc",
    created_at: "2026-07-30T00:00:00Z",
    ...overrides,
  };
}

describe("tradeRowKey", () => {
  it("keys by tx + log index when both are present", () => {
    const t = trade({ tx_number: "0xdead", tx_in_block: 7 });
    expect(tradeRowKey(t)).toBe("0xdead|7");
  });

  it("gives multi-swap rows in one tx distinct keys via their log index", () => {
    const a = trade({ tx_number: "0xdead", tx_in_block: 1 });
    const b = trade({ tx_number: "0xdead", tx_in_block: 2 });
    expect(tradeRowKey(a)).not.toBe(tradeRowKey(b));
  });

  it("falls back to op_index when tx_in_block is missing", () => {
    const t = trade({ tx_number: "0xdead", tx_in_block: null, op_index: 3 });
    expect(tradeRowKey(t)).toBe("0xdead|3");
  });

  it("distinguishes index-less rows by their amounts in the composite key", () => {
    const a = trade({ tx_number: "0xdead", swap_token_0_amt: "1", swap_token_1_amt: "-2" });
    const b = trade({ tx_number: "0xdead", swap_token_0_amt: "5", swap_token_1_amt: "-6" });
    expect(tradeRowKey(a)).not.toBe(tradeRowKey(b));
  });
});

describe("dedupeTrades", () => {
  it("drops rows that collapse to the same key, keeping the first", () => {
    const first = trade({ tx_number: "0xdead", tx_in_block: 1, usd_volume: "10" });
    const dupe = trade({ tx_number: "0xdead", tx_in_block: 1, usd_volume: "99" });
    const out = dedupeTrades([first, dupe]);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(first);
  });

  it("keeps distinct swaps from the same multi-swap transaction", () => {
    const a = trade({ tx_number: "0xdead", tx_in_block: 1 });
    const b = trade({ tx_number: "0xdead", tx_in_block: 2 });
    expect(dedupeTrades([a, b])).toHaveLength(2);
  });

  it("preserves feed order (newest first stays first)", () => {
    const a = trade({ tx_number: "0xa", tx_in_block: 1 });
    const b = trade({ tx_number: "0xb", tx_in_block: 1 });
    const c = trade({ tx_number: "0xc", tx_in_block: 1 });
    expect(dedupeTrades([a, b, c, b])).toEqual([a, b, c]);
  });

  it("yields keys unique enough to use as React row keys", () => {
    const rows = dedupeTrades([
      trade({ tx_number: "0xa", tx_in_block: 1 }),
      trade({ tx_number: "0xa", tx_in_block: 1 }),
      trade({ tx_number: "0xa", tx_in_block: 2 }),
      trade({ tx_number: "0xb", tx_in_block: null, op_index: null }),
    ]);
    const keys = rows.map(tradeRowKey);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("tradeSizeTier", () => {
  it("returns null for missing, zero, or negative volume", () => {
    expect(tradeSizeTier(null)).toBeNull();
    expect(tradeSizeTier(undefined)).toBeNull();
    expect(tradeSizeTier(0)).toBeNull();
    expect(tradeSizeTier(-50)).toBeNull();
  });

  it("maps the tier boundaries the pair page and live feed share", () => {
    expect(tradeSizeTier(5)?.label).toBe("Shrimp");
    expect(tradeSizeTier(10)?.label).toBe("Fish");
    expect(tradeSizeTier(100)?.label).toBe("Small");
    expect(tradeSizeTier(1_000)?.label).toBe("Dolphin");
    expect(tradeSizeTier(10_000)?.label).toBe("Whale");
    expect(tradeSizeTier(100_000)?.label).toBe("Mega");
  });
});

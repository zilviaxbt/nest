import { describe, expect, it } from "vitest";
import { holdingAmount, holdingValueUsd, holdingsTotalUsd, sortHoldings } from "./holdings";

function h(balance: string, decimals: number, priceUsd: number | null) {
  return { balance, decimals, priceUsd };
}

describe("holdingAmount", () => {
  it("scales raw base units by decimals", () => {
    expect(holdingAmount(h("1500000", 6, null))).toBe(1.5);
    expect(holdingAmount(h("1000000000000000000", 18, null))).toBe(1);
  });

  it("treats null decimals as 18 and bad input as 0", () => {
    expect(holdingAmount({ balance: "1000000000000000000", decimals: null as unknown as number })).toBe(1);
    expect(holdingAmount({ balance: "not-a-number", decimals: 18 })).toBe(0);
  });
});

describe("holdingValueUsd", () => {
  it("multiplies the scaled amount by the price", () => {
    expect(holdingValueUsd(h("2000000", 6, 3))).toBe(6);
  });

  it("returns null when unpriced", () => {
    expect(holdingValueUsd(h("2000000", 6, null))).toBeNull();
  });

  it("returns null for a non-finite price instead of NaN", () => {
    expect(holdingValueUsd(h("2000000", 6, Number.NaN))).toBeNull();
  });
});

describe("sortHoldings", () => {
  it("orders priced holdings by USD value, then unpriced by scaled amount", () => {
    const small6dec = h("5000000", 6, null); // 5 tokens, unpriced
    const big18dec = h("2000000000000000000", 18, null); // 2 tokens, unpriced — raw string is larger!
    const cheap = h("1000000000000000000", 18, 1); // $1
    const valuable = h("1000000", 6, 100); // $100 despite tiny raw balance
    const out = sortHoldings([big18dec, cheap, small6dec, valuable]);
    expect(out).toEqual([valuable, cheap, small6dec, big18dec]);
  });

  it("does not mutate the input array", () => {
    const input = [h("1", 0, null), h("2", 0, null)];
    const copy = [...input];
    sortHoldings(input);
    expect(input).toEqual(copy);
  });
});

describe("holdingsTotalUsd", () => {
  it("sums only priced holdings", () => {
    expect(holdingsTotalUsd([h("1000000", 6, 2), h("999", 6, null), h("3000000", 6, 1)])).toBe(5);
  });

  it("is null (not $0) when nothing is priced", () => {
    expect(holdingsTotalUsd([h("1000000", 6, null)])).toBeNull();
    expect(holdingsTotalUsd([])).toBeNull();
  });
});

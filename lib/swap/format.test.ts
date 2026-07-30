import { describe, expect, it } from "vitest";
import {
  bpsToPercent,
  formatTokenAmount,
  fromBaseUnits,
  isValidPositiveAmount,
  toBaseUnits,
} from "./format";

describe("base-unit conversion (no floating point)", () => {
  it("converts human decimals to base units", () => {
    expect(toBaseUnits("1", 18)).toBe("1000000000000000000");
    expect(toBaseUnits("1.5", 18)).toBe("1500000000000000000");
    expect(toBaseUnits("0.000001", 6)).toBe("1");
    expect(toBaseUnits("1234.56", 2)).toBe("123456");
  });

  it("throws on invalid input", () => {
    expect(() => toBaseUnits("", 18)).toThrow();
    expect(() => toBaseUnits(".", 18)).toThrow();
    expect(() => toBaseUnits("abc", 18)).toThrow();
  });

  it("round-trips through base units", () => {
    expect(fromBaseUnits(toBaseUnits("42.123456", 18), 18)).toBe("42.123456");
  });

  it("validates positive amounts", () => {
    expect(isValidPositiveAmount("1", 18)).toBe(true);
    expect(isValidPositiveAmount("0", 18)).toBe(false);
    expect(isValidPositiveAmount("0.0", 18)).toBe(false);
    expect(isValidPositiveAmount("-1", 18)).toBe(false);
    expect(isValidPositiveAmount("notanumber", 18)).toBe(false);
  });

  it("formats base-unit amounts for display", () => {
    expect(formatTokenAmount("1000000000000000000", 18)).toBe("1");
    expect(formatTokenAmount("1500000000000000000", 18)).toBe("1.5");
    expect(formatTokenAmount("1234567890000000000", 18, 4)).toBe("1.2345");
    expect(formatTokenAmount("0", 18)).toBe("0");
  });

  it("formats basis points as a percent", () => {
    expect(bpsToPercent(15)).toBe("0.15%");
    expect(bpsToPercent(500)).toBe("5.00%");
  });
});

import { describe, expect, it } from "vitest";
import { formatBalanceEth, formatBalanceUsd } from "./balance-display";

describe("formatBalanceEth", () => {
  it("returns an em dash for missing or malformed wei", () => {
    expect(formatBalanceEth(null)).toBe("—");
    expect(formatBalanceEth(undefined)).toBe("—");
    expect(formatBalanceEth("")).toBe("—");
    expect(formatBalanceEth("  ")).toBe("—");
    expect(formatBalanceEth("0x2a")).toBe("—");
    expect(formatBalanceEth("not-a-number")).toBe("—");
    expect(formatBalanceEth("-5")).toBe("—");
  });

  it("shows a plain zero for a zero balance", () => {
    expect(formatBalanceEth("0")).toBe("0");
  });

  it("formats human-range balances with limited fractions", () => {
    expect(formatBalanceEth("1000000000000000000")).toBe("1"); // 1 ETH
    expect(formatBalanceEth("1234500000000000000")).toBe("1.2345");
    expect(formatBalanceEth("1234567890000000000")).toBe("1.2346"); // rounds, 4 frac
    expect(formatBalanceEth("12345000000000000")).toBe("0.012345"); // sub-1: 6 frac
  });

  it("groups thousands for whale balances and drops fractions above 1M", () => {
    expect(formatBalanceEth("1234500000000000000000")).toBe("1,234.5");
    expect(formatBalanceEth("12345678900000000000000000")).toBe("12,345,679");
  });

  it("keeps dust readable without exponential notation", () => {
    expect(formatBalanceEth("42")).toBe("0.000000000000000042"); // 42 wei
    expect(formatBalanceEth("1")).toBe("0.000000000000000001"); // 1 wei
  });
});

describe("formatBalanceUsd", () => {
  it("returns an em dash for unknown or invalid values", () => {
    expect(formatBalanceUsd(null)).toBe("—");
    expect(formatBalanceUsd(undefined)).toBe("—");
    expect(formatBalanceUsd(Number.NaN)).toBe("—");
    expect(formatBalanceUsd(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatBalanceUsd(-1)).toBe("—");
  });

  it("shows $0.00 only for a true zero", () => {
    expect(formatBalanceUsd(0)).toBe("$0.00");
  });

  it("never misreports dust as zero", () => {
    expect(formatBalanceUsd(0.004)).toBe("<$0.01");
    expect(formatBalanceUsd(1.05e-13)).toBe("<$0.01");
    expect(formatBalanceUsd(0.006)).toBe("$0.01");
  });

  it("formats ordinary and huge values with grouped two-decimal dollars", () => {
    expect(formatBalanceUsd(1234.5)).toBe("$1,234.50");
    expect(formatBalanceUsd(0.25)).toBe("$0.25");
    expect(formatBalanceUsd(1234567890123.45)).toBe("$1.23T");
  });
});

describe("formatBalanceUsd compact notation", () => {
  // A junk-priced token once pushed a 51-digit dollar string into the address
  // hero. The backend now rejects artifact prices at the source; this pins the
  // display-side belt: large totals compact instead of wrecking the layout.
  it("compacts totals at a million and above", () => {
    expect(formatBalanceUsd(1_000_000)).toBe("$1M");
    expect(formatBalanceUsd(2_410_000_000)).toBe("$2.41B");
  });

  it("keeps exact grouped dollars below a million", () => {
    expect(formatBalanceUsd(999_999.99)).toBe("$999,999.99");
    expect(formatBalanceUsd(815.88)).toBe("$815.88");
  });

  it("stays finite-length even for absurd inputs", () => {
    expect(formatBalanceUsd(2.08e50)).toBe("—");
  });
});

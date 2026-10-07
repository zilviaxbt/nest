import { describe, expect, it } from "vitest";
import {
  bpsToPercentInput,
  computeMaxAmount,
  computeUsdValues,
  formatBalanceDisplay,
  formatUsd,
  isCrossChain,
  networkName,
  percentToBps,
  regionRefusalFrom,
  resolvePrimaryButton,
  resolveRegionBlock,
  NATIVE_GAS_RESERVE,
} from "./widget-logic";
import { regionButtonLabel, regionNotice, regionTicker } from "./region-copy";
import { SwapClientError } from "./client";

describe("resolvePrimaryButton", () => {
  const base = {
    isConnected: true,
    hasTokenOut: true,
    hasValidAmount: true,
    quoteReady: true,
    loading: false,
    hasUnacknowledgedWarnings: false,
    crossChain: false,
  };

  it("asks to connect first", () => {
    const r = resolvePrimaryButton({ ...base, isConnected: false });
    expect(r.intent).toBe("connect");
    expect(r.label).toBe("Connect wallet");
    expect(r.disabled).toBe(false);
  });

  it("progresses through token, amount, loading, quote", () => {
    expect(resolvePrimaryButton({ ...base, hasTokenOut: false }).label).toBe("Select a token");
    expect(resolvePrimaryButton({ ...base, hasValidAmount: false }).label).toBe("Enter an amount");
    expect(resolvePrimaryButton({ ...base, loading: true }).label).toBe("Fetching best price…");
    expect(resolvePrimaryButton({ ...base, quoteReady: false }).label).toBe("Route unavailable");
  });

  it("flags insufficient balance before quoting", () => {
    const r = resolvePrimaryButton({ ...base, insufficientBalance: true });
    expect(r.label).toBe("Insufficient balance");
    expect(r.disabled).toBe(true);
  });

  it("requires warning acknowledgement", () => {
    const r = resolvePrimaryButton({ ...base, hasUnacknowledgedWarnings: true });
    expect(r.disabled).toBe(true);
    expect(r.label).toBe("Acknowledge warnings");
  });

  it("labels review vs cross-chain review (sentence case — button law)", () => {
    expect(resolvePrimaryButton(base).label).toBe("Review swap");
    expect(resolvePrimaryButton({ ...base, crossChain: true }).label).toBe("Review cross-chain swap");
  });
});

describe("computeMaxAmount", () => {
  it("reserves gas for native tokens", () => {
    expect(computeMaxAmount(1.5, true)).toBe((1.5 - NATIVE_GAS_RESERVE).toFixed(8).replace(/0+$/, ""));
  });

  it("uses the full balance for ERC-20 tokens", () => {
    expect(computeMaxAmount(1.5, false)).toBe("1.5");
  });

  it("never returns negative and handles zero/invalid", () => {
    expect(computeMaxAmount(0, true)).toBe("0");
    expect(computeMaxAmount(0.0001, true)).toBe("0");
    expect(computeMaxAmount(Number.NaN, false)).toBe("0");
  });
});

describe("slippage percent <-> bps", () => {
  it("renders bps as percent", () => {
    expect(bpsToPercentInput(50)).toBe("0.5");
    expect(bpsToPercentInput(15)).toBe("0.15");
    expect(bpsToPercentInput(500)).toBe("5");
  });

  it("parses percent to clamped bps", () => {
    expect(percentToBps("0.5", 500)).toBe(50);
    expect(percentToBps("5", 500)).toBe(500);
    expect(percentToBps("10", 500)).toBe(500); // clamped to max
    expect(percentToBps("0", 500)).toBeNull();
    expect(percentToBps("", 500)).toBeNull();
    expect(percentToBps("abc", 500)).toBeNull();
  });
});

describe("chain helpers", () => {
  it("detects cross-chain", () => {
    expect(isCrossChain(1, 4663)).toBe(true);
    expect(isCrossChain(4663, 4663)).toBe(false);
  });

  it("names networks", () => {
    expect(networkName(1)).toBe("Ethereum");
    expect(networkName(4663)).toBe("Robinhood Chain");
    expect(networkName(10)).toBe("Chain 10");
  });
});

describe("formatBalanceDisplay", () => {
  it("formats a range of balances compactly", () => {
    expect(formatBalanceDisplay(undefined)).toBe("0");
    expect(formatBalanceDisplay(0)).toBe("0");
    expect(formatBalanceDisplay(0.00001)).toBe("<0.0001");
    expect(formatBalanceDisplay(0.25)).toBe("0.25");
    expect(formatBalanceDisplay(1234.5)).toBe("1,234.5");
  });
});

describe("formatUsd", () => {
  it("formats known values to two decimals with a $ prefix", () => {
    expect(formatUsd(15.132)).toBe("$15.13");
    expect(formatUsd(1234.5)).toBe("$1,234.50");
    expect(formatUsd(0)).toBe("$0.00");
  });

  it("collapses sub-cent positives and rejects unknown/invalid values", () => {
    expect(formatUsd(0.004)).toBe("<$0.01");
    expect(formatUsd(undefined)).toBeUndefined();
    expect(formatUsd(Number.NaN)).toBeUndefined();
    expect(formatUsd(-1)).toBeUndefined();
  });
});

describe("computeUsdValues", () => {
  it("computes each side from its own price", () => {
    const { usdIn, usdOut } = computeUsdValues({
      amountIn: 100,
      amountOut: 0.0089,
      priceInUsd: 0.15,
      priceOutUsd: 1700,
    });
    expect(usdIn).toBe("$15.00");
    expect(usdOut).toBe("$15.13");
  });

  it("mirrors the known side when the other price is missing", () => {
    const { usdIn, usdOut } = computeUsdValues({
      amountIn: 100,
      amountOut: 0.0089,
      priceInUsd: 0.15,
      // no priceOutUsd
    });
    expect(usdIn).toBe("$15.00");
    expect(usdOut).toBe("$15.00");
  });

  it("leaves the receive side blank until an output amount exists", () => {
    const { usdIn, usdOut } = computeUsdValues({
      amountIn: 100,
      priceInUsd: 0.15,
    });
    expect(usdIn).toBe("$15.00");
    expect(usdOut).toBeUndefined();
  });

  it("rests at $0 on both sides when nothing is entered", () => {
    // Zero of anything is worth zero, so the idle ticket may say so outright
    // — even with no prices known at all.
    expect(computeUsdValues({})).toEqual({ usdIn: "$0.00", usdOut: "$0.00" });
    expect(computeUsdValues({ amountIn: 0, priceInUsd: 1700 })).toEqual({
      usdIn: "$0.00",
      usdOut: "$0.00",
    });
  });

  it("does NOT read $0 while a quote is in flight — pending is unknown, not zero", () => {
    const { usdIn, usdOut } = computeUsdValues({
      amountIn: 2,
      priceInUsd: 1700,
      // amountOut absent: the quote has not landed yet.
    });
    expect(usdIn).toBe("$3,400.00");
    expect(usdOut).toBeUndefined();
  });
});

describe("computeMaxAmount floors — MAX may never exceed the balance", () => {
  it("floors the 8th decimal instead of rounding up past the balance", () => {
    // The owner-reported shape: a balance whose 9th decimal would round UP.
    const balance = 19607.650146335;
    const max = computeMaxAmount(balance, false);
    expect(max).toBe("19607.65014633");
    expect(Number(max)).toBeLessThanOrEqual(balance);
  });

  it("MAX output always passes the sufficiency check that gates the button", () => {
    for (const balance of [19607.650146335, 0.000000019, 1.999999995, 123.456789004999]) {
      const max = Number(computeMaxAmount(balance, false));
      expect(max).toBeLessThanOrEqual(balance);
    }
  });

  it("native reserve still applies before flooring", () => {
    const max = Number(computeMaxAmount(1.0, true));
    expect(max).toBeLessThanOrEqual(1.0 - 0.0005);
  });
});

describe("Stock Token region block (ticket state)", () => {
  const base = {
    isConnected: true,
    hasTokenOut: true,
    hasValidAmount: true,
    quoteReady: true,
    loading: false,
    hasUnacknowledgedWarnings: false,
    crossChain: false,
  };
  const NVDA_BLOCK = { symbol: "NVDA" };

  it("T-W1: a region block disables the button with the region label", () => {
    expect(resolvePrimaryButton({ ...base, regionBlock: NVDA_BLOCK })).toEqual({
      label: "NVDA unavailable in your region",
      disabled: true,
      intent: "disabled",
    });
    expect(resolvePrimaryButton({ ...base, regionBlock: null }).label).toBe("Review swap");
  });

  it("T-W2: the region state outranks every other button state, Connect wallet included", () => {
    for (const state of [
      { isConnected: false },
      { hasTokenOut: false },
      { hasValidAmount: false },
      { insufficientBalance: true },
      { loading: true },
      { quoteReady: false },
      { hasUnacknowledgedWarnings: true },
      { crossChain: true },
    ]) {
      const r = resolvePrimaryButton({ ...base, ...state, regionBlock: NVDA_BLOCK });
      expect(r, JSON.stringify(state)).toEqual({
        label: "NVDA unavailable in your region",
        disabled: true,
        intent: "disabled",
      });
    }
  });

  it("T-W3: names the input side first, then the output side", () => {
    const usdg = { symbol: "USDG", restricted: false };
    const nvda = { symbol: "NVDA", restricted: true };
    const tsla = { symbol: "TSLA", restricted: true };
    expect(resolveRegionBlock(nvda, usdg)).toEqual({ symbol: "NVDA" });
    expect(resolveRegionBlock(usdg, nvda)).toEqual({ symbol: "NVDA" });
    expect(resolveRegionBlock(usdg, null)).toBeNull();
    expect(resolveRegionBlock(null, null)).toBeNull();
    expect(resolveRegionBlock(usdg, { symbol: "ETH", restricted: false })).toBeNull();
    expect(resolveRegionBlock(tsla, nvda)).toEqual({ symbol: "TSLA" });
  });

  it("T-W4: recognises a REGION_RESTRICTED refusal and nothing else", () => {
    const token = { chainId: 4663, address: "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec", symbol: "NVDA" };
    const refused = new SwapClientError({
      error: "NVDA is not tradable in your region.",
      code: "REGION_RESTRICTED",
      retryable: false,
      correlationId: "c",
      token,
    });
    expect(regionRefusalFrom(refused)).toEqual({ token });
    expect(regionRefusalFrom({ code: "REGION_RESTRICTED" })).toEqual({ token: null });
    expect(regionRefusalFrom({ code: "REGION_RESTRICTED", token: { chainId: "4663" } })).toEqual({ token: null });
    expect(regionRefusalFrom({ code: "NO_ROUTE" })).toBeNull();
    expect(regionRefusalFrom(new Error("REGION_RESTRICTED"))).toBeNull();
    expect(regionRefusalFrom(null)).toBeNull();
    expect(regionRefusalFrom("REGION_RESTRICTED")).toBeNull();
  });

  it("T-W5: the copy is exact, falls back without a ticker, and survives hostile symbols", () => {
    expect(regionButtonLabel("NVDA")).toBe("NVDA unavailable in your region");
    expect(regionNotice("NVDA")).toBe("NVDA is not tradable in your region.");
    expect(regionButtonLabel(null)).toBe("Unavailable in your region");
    expect(regionNotice(undefined)).toBe("This token is not tradable in your region.");
    expect(regionNotice("")).toBe("This token is not tradable in your region.");
    expect(regionTicker("NV‮DA")).toBe("NVDA"); // bidi override stripped
    expect(regionTicker("  NV​DA \n")).toBe("NVDA");
    expect(regionTicker("BRK B")).toBe("BRK B");
    expect(regionTicker("\u0000‮")).toBeNull();
    const huge = regionTicker("N".repeat(40_000));
    expect(huge).toBe(`${"N".repeat(15)}…`);
    expect(Array.from(huge!)).toHaveLength(16);
    expect(regionTicker("1234567890123456")).toBe("1234567890123456"); // exactly 16 is kept whole
  });
});

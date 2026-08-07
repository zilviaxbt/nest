import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_FOCUS_CHARTS,
  getFocusableCharts,
  isPairBroadcast,
  parseChartHotkey,
  pickTokenAddress,
  setFocusableCharts,
  subscribeFocusableCharts,
  type PairBroadcast,
} from "./pair-broadcast";

const ADDR = `0x${"ab12".repeat(10)}`;

const PAYLOAD: PairBroadcast = {
  source: "chart",
  poolName: "HOOD/USDC",
  poolAddress: "HOOD$USDC",
  baseSymbol: "HOOD",
  quoteSymbol: "USDC",
  tokenAddress: ADDR,
  chainId: 4663,
};

afterEach(() => {
  setFocusableCharts(0);
});

describe("isPairBroadcast", () => {
  it("accepts a complete payload, with or without a token address", () => {
    expect(isPairBroadcast(PAYLOAD)).toBe(true);
    expect(isPairBroadcast({ ...PAYLOAD, tokenAddress: null })).toBe(true);
  });

  it("rejects missing/empty fields, bad addresses, and bad chain ids", () => {
    expect(isPairBroadcast(null)).toBe(false);
    expect(isPairBroadcast({})).toBe(false);
    expect(isPairBroadcast({ ...PAYLOAD, source: "" })).toBe(false);
    expect(isPairBroadcast({ ...PAYLOAD, baseSymbol: 7 })).toBe(false);
    expect(isPairBroadcast({ ...PAYLOAD, poolName: "x".repeat(201) })).toBe(false);
    expect(isPairBroadcast({ ...PAYLOAD, tokenAddress: "0x123" })).toBe(false);
    expect(isPairBroadcast({ ...PAYLOAD, tokenAddress: undefined })).toBe(false);
    expect(isPairBroadcast({ ...PAYLOAD, chainId: 0 })).toBe(false);
    expect(isPairBroadcast({ ...PAYLOAD, chainId: 1.5 })).toBe(false);
  });
});

describe("pickTokenAddress", () => {
  it("returns the first real contract address, trimming whitespace", () => {
    expect(pickTokenAddress(null, "not-an-address", ` ${ADDR} `)).toBe(ADDR);
    expect(pickTokenAddress("HOOD/USDC", undefined)).toBeNull();
    expect(pickTokenAddress()).toBeNull();
  });
});

describe("parseChartHotkey", () => {
  const base = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };

  it("maps ⌘/Ctrl + 1–9 to the chart index", () => {
    expect(parseChartHotkey({ ...base, key: "1", metaKey: true })).toBe(1);
    expect(parseChartHotkey({ ...base, key: "9", ctrlKey: true })).toBe(9);
  });

  it("ignores bare digits, modified combos, and non-digits", () => {
    expect(parseChartHotkey({ ...base, key: "1" })).toBeNull();
    expect(parseChartHotkey({ ...base, key: "0", metaKey: true })).toBeNull();
    expect(parseChartHotkey({ ...base, key: "1", metaKey: true, altKey: true })).toBeNull();
    expect(parseChartHotkey({ ...base, key: "1", ctrlKey: true, shiftKey: true })).toBeNull();
    expect(parseChartHotkey({ ...base, key: "a", metaKey: true })).toBeNull();
  });
});

describe("focusable-chart registry", () => {
  it("clamps to 0..MAX and notifies only on change", () => {
    let ticks = 0;
    const off = subscribeFocusableCharts(() => ticks++);
    setFocusableCharts(3);
    expect(getFocusableCharts()).toBe(3);
    setFocusableCharts(3); // no change → no tick
    setFocusableCharts(99);
    expect(getFocusableCharts()).toBe(MAX_FOCUS_CHARTS);
    setFocusableCharts(-2);
    expect(getFocusableCharts()).toBe(0);
    off();
    expect(ticks).toBe(3);
  });
});

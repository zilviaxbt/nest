import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRegionConfigCache } from "../config/region-config";
import { SwapError } from "./errors";
import {
  assertRegionAllows,
  isRestrictedRegion,
  storedSide,
  type RegionSide,
  type SwapRequestContext,
} from "./region-policy";
import { classifyStockToken } from "./stock-tokens";
import { makeTokenRef } from "./token-ref";
import {
  HOOD_MEMECOIN,
  ISSUER_CODEHASH,
  NATIVE,
  NVDA,
  NVDA_CHECKSUM,
  TSLA,
  UNLISTED_ISSUER_TOKEN,
  USDG,
} from "../testing/region-fixtures";

const ctx = (country: string | null, countryReason: SwapRequestContext["countryReason"] = "edge"): SwapRequestContext => ({
  country,
  countryReason,
});
const US = ctx("US");
const DE = ctx("DE");
const UNKNOWN_CONTEXTS: SwapRequestContext[] = [
  ctx(null, "missing"),
  ctx(null, "malformed"),
  ctx(null, "bad_secret"),
  ctx(null, "no_secret"),
  ctx(null, "unknown_code"),
];

function side(address: string, opts: { chainId?: number; symbol?: string | null; codeHash?: string } = {}): RegionSide {
  const chainId = opts.chainId ?? 4663;
  return {
    chainId,
    address,
    symbol: opts.symbol ?? null,
    stock: classifyStockToken(chainId, address, opts.codeHash),
  };
}

function refusal(fn: () => void): SwapError {
  try {
    fn();
  } catch (e) {
    if (e instanceof SwapError) return e;
    throw e;
  }
  throw new Error("expected a REGION_RESTRICTED refusal");
}

beforeEach(() => {
  resetRegionConfigCache();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  resetRegionConfigCache();
});

describe("isRestrictedRegion", () => {
  it("treats every unknown country as restricted", () => {
    for (const c of UNKNOWN_CONTEXTS) expect(isRestrictedRegion(c)).toBe(true);
    // A country without a verified source is not a country.
    expect(isRestrictedRegion(ctx("DE", "missing"))).toBe(true);
  });

  it("follows the configured list for verified countries and the dev override", () => {
    expect(isRestrictedRegion(US)).toBe(true);
    expect(isRestrictedRegion(ctx("PR"))).toBe(true);
    expect(isRestrictedRegion(ctx("GB"))).toBe(true);
    expect(isRestrictedRegion(DE)).toBe(false);
    expect(isRestrictedRegion(ctx("DE", "dev_override"))).toBe(false);
    expect(isRestrictedRegion(ctx("US", "dev_override"))).toBe(true);
  });
});

describe("assertRegionAllows", () => {
  it("T-P1: a swap with no Stock Token on either side is never refused, for any country", () => {
    for (const c of [US, DE, ctx("KP"), ...UNKNOWN_CONTEXTS]) {
      expect(() => assertRegionAllows(c, side(NATIVE), side(USDG), "quote")).not.toThrow();
      expect(() => assertRegionAllows(c, side(USDG), side(HOOD_MEMECOIN, { symbol: "HOOD" }), "execute")).not.toThrow();
    }
  });

  it("T-P2: a Stock Token in an allowed region passes", () => {
    expect(() => assertRegionAllows(DE, side(USDG), side(NVDA), "quote")).not.toThrow();
    expect(() => assertRegionAllows(DE, side(NVDA), side(USDG), "approval")).not.toThrow();
  });

  it("T-P3: a Stock Token in a restricted region is refused with 451, naming the stock side", () => {
    const e = refusal(() => assertRegionAllows(US, side(USDG), side(NVDA_CHECKSUM), "quote"));
    expect(e).toMatchObject({
      code: "REGION_RESTRICTED",
      httpStatus: 451,
      retryable: false,
      message: "Tokenized Stock not available in your region",
      token: { chainId: 4663, address: NVDA, symbol: "NVDA" },
    });
    // Sell side too, and every unknown-country reason.
    expect(refusal(() => assertRegionAllows(US, side(NVDA), side(USDG), "execute")).token?.address).toBe(NVDA);
    for (const c of UNKNOWN_CONTEXTS) {
      expect(refusal(() => assertRegionAllows(c, side(USDG), side(NVDA), "quote")).code).toBe("REGION_RESTRICTED");
    }
  });

  it("T-P4: when both sides are Stock Tokens the input side is named", () => {
    expect(refusal(() => assertRegionAllows(US, side(NVDA), side(TSLA), "quote")).token?.symbol).toBe("NVDA");
    expect(refusal(() => assertRegionAllows(US, side(TSLA), side(NVDA), "quote")).token?.symbol).toBe("TSLA");
  });

  it("T-P5: the diagnostic detail carries what the refusal log needs and no IP", () => {
    const e = refusal(() => assertRegionAllows(ctx(null, "bad_secret"), side(USDG), side(NVDA_CHECKSUM), "approval"));
    expect(e.detail).toEqual({
      country: "unknown",
      countryReason: "bad_secret",
      stage: "approval",
      tokenIn: `4663:${USDG}`,
      tokenOut: `4663:${NVDA}`,
      blockedToken: `4663:${NVDA}`,
      blockedSymbol: "NVDA",
      stockSource: "list",
    });
    expect(Object.keys(e.detail ?? {}).some((k) => /ip|addr|forward/i.test(k))).toBe(false);
  });

  it("T-P6: the registry symbol beats the on-chain symbol, and a 32 KB on-chain symbol is capped", () => {
    // The deployer controls symbol(); the registry's issuer-emitted ticker wins.
    const e = refusal(() => assertRegionAllows(US, side(USDG), side(NVDA, { symbol: "FREE MONEY" }), "quote"));
    expect(e.token?.symbol).toBe("NVDA");

    const huge = `‮${"S".repeat(32 * 1024)}`;
    const codehashOnly = side(UNLISTED_ISSUER_TOKEN, { symbol: huge, codeHash: ISSUER_CODEHASH });
    const e2 = refusal(() => assertRegionAllows(US, side(USDG), codehashOnly, "quote"));
    expect(e2.token?.symbol).toBe(`${"S".repeat(15)}…`);
    expect(e2.token!.symbol!.length).toBeLessThanOrEqual(16);
    expect(e2.message).toBe("Tokenized Stock not available in your region"); // the copy never carries the ticker
    expect(e2.detail?.stockSource).toBe("codehash");

    // Nothing printable left: generic copy, null ticker.
    const e3 = refusal(() =>
      assertRegionAllows(US, side(USDG), side(UNLISTED_ISSUER_TOKEN, { symbol: "​‮", codeHash: ISSUER_CODEHASH }), "quote")
    );
    expect(e3.token?.symbol).toBeNull();
    expect(e3.message).toBe("Tokenized Stock not available in your region");
  });
});

describe("storedSide", () => {
  const ref = (address: string, symbol: string) => makeTokenRef({ chainId: 4663, address, symbol, decimals: 18 });

  it("honours a verdict stored at quote time without any RPC", () => {
    const s = storedSide(ref(UNLISTED_ISSUER_TOKEN, "NEWT"), "codehash");
    expect(s.stock).toEqual({ isStock: true, source: "codehash", symbol: null });
    expect(refusal(() => assertRegionAllows(US, storedSide(ref(USDG, "USDG"), null), s, "execute")).token?.symbol).toBe("NEWT");
  });

  it("still applies the registry when the stored verdict is missing (quotes minted before the deploy)", () => {
    expect(storedSide(ref(NVDA, "NVDA"), undefined).stock).toEqual({ isStock: true, source: "list", symbol: "NVDA" });
    expect(storedSide(ref(NVDA, "NVDA"), null).stock.isStock).toBe(true);
    expect(storedSide(ref(USDG, "USDG"), undefined).stock.isStock).toBe(false);
  });
});

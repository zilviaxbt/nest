import { describe, expect, it } from "vitest";

import {
  formatFeePercent,
  fullRangeTicks,
  poolRoutingSupport,
  tickSpacingForFee,
  V2_FACTORY,
  V3_FACTORY,
} from "./constants";

describe("formatFeePercent", () => {
  it("renders the Uniswap tiers", () => {
    expect(formatFeePercent(100)).toBe("0.01%");
    expect(formatFeePercent(500)).toBe("0.05%");
    expect(formatFeePercent(3000)).toBe("0.30%");
    expect(formatFeePercent(10_000)).toBe("1.00%");
  });

  it("says unknown rather than guessing 0.30%", () => {
    // Defaulting here is how every pool came to be labelled "0.30%" regardless of
    // what it actually charged, including v3 pools on other tiers.
    expect(formatFeePercent(null)).toBe("—");
    expect(formatFeePercent(undefined)).toBe("—");
    expect(formatFeePercent(Number.NaN)).toBe("—");
    expect(formatFeePercent(Number.POSITIVE_INFINITY)).toBe("—");
  });

  it("renders zero as a real tier, not as unknown", () => {
    // 0 is a legitimate (if unusual) fee; only absence is unknown.
    expect(formatFeePercent(0)).toBe("0.00%");
  });
});

describe("tickSpacingForFee", () => {
  it("matches Uniswap v3's spacings", () => {
    expect(tickSpacingForFee(100)).toBe(1);
    expect(tickSpacingForFee(500)).toBe(10);
    expect(tickSpacingForFee(3000)).toBe(60);
    expect(tickSpacingForFee(10_000)).toBe(200);
  });
});

describe("fullRangeTicks", () => {
  it("aligns to the tier's spacing and stays inside Uniswap's tick bounds", () => {
    for (const fee of [100, 500, 3000, 10_000]) {
      const spacing = tickSpacingForFee(fee);
      const { tickLower, tickUpper } = fullRangeTicks(fee);
      // An unaligned tick makes mint revert. Math.abs because the remainder of a
      // negative tick is -0, and Object.is(-0, 0) is false.
      expect(Math.abs(tickLower % spacing)).toBe(0);
      expect(Math.abs(tickUpper % spacing)).toBe(0);
      expect(tickLower).toBeGreaterThanOrEqual(-887272);
      expect(tickUpper).toBeLessThanOrEqual(887272);
      expect(tickLower).toBeLessThan(tickUpper);
    }
  });
});

describe("poolRoutingSupport", () => {
  it("recognises the factories this app has a router for", () => {
    expect(poolRoutingSupport(V2_FACTORY)).toBe("supported");
    expect(poolRoutingSupport(V3_FACTORY)).toBe("supported");
    expect(poolRoutingSupport(V2_FACTORY.toLowerCase())).toBe("supported");
  });

  it("flags a pool from the chain's other indexed v2 factory", () => {
    expect(poolRoutingSupport("0xFC2E4Da3EdB2E18100473339c763705d263D20A9")).toBe(
      "unsupported",
    );
  });

  it("reports unknown when the adapter supplies no factory", () => {
    // The DexScreener adapter sends an empty string for every pool, so this cannot
    // be judged from the DTO — only the on-chain identity check can decide.
    expect(poolRoutingSupport("")).toBe("unknown");
    expect(poolRoutingSupport(null)).toBe("unknown");
    expect(poolRoutingSupport(undefined)).toBe("unknown");
  });
});

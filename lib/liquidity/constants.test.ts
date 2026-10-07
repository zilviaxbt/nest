import { describe, expect, it } from "vitest";

import {
  formatFeePercent,
  fullRangeTicks,
  poolRoutingSupport,
  tickSpacingForFee,
  V2_FACTORY,
  V3_FACTORY,
  v3PoolAddress,
} from "./constants";

describe("v3PoolAddress", () => {
  // Official pools as production's Postgres indexes them (read-only, 2026-10-07).
  const CASHCAT = "0x020bfc650a365f8bb26819deaabf3e21291018b4";
  const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";

  it("derives the official factory's pool for each fee tier of a pair", () => {
    expect(v3PoolAddress(CASHCAT, WETH, 500).toLowerCase()).toBe("0xa3103a9b16d17ba6601a7cca4954bc9abed5593c");
    expect(v3PoolAddress(CASHCAT, WETH, 3000).toLowerCase()).toBe("0xd42a491087a15e5afd51feb3606066cc152d2b09");
    expect(v3PoolAddress(CASHCAT, WETH, 10_000).toLowerCase()).toBe("0xa70fc67c9f69da90b63a0e4c05d229954574e313");
    expect(v3PoolAddress(WETH, "0x461bf4e59c694b37427e352dab8512c3932ecafe", 10_000).toLowerCase())
      .toBe("0xddc0ecd5a704247ecc46576bd7c08cc67b4385ba");
  });

  it("gives the same pool whatever the token order or case", () => {
    const pool = v3PoolAddress(CASHCAT, WETH, 3000);
    expect(v3PoolAddress(WETH, CASHCAT, 3000)).toBe(pool);
    expect(v3PoolAddress(CASHCAT.replace("bfc", "BFC"), WETH.toUpperCase().replace("0X", "0x"), 3000)).toBe(pool);
  });
});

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
